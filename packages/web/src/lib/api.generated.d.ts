/**
 * Generated from the server's OpenAPI document by `bun run generate:api-types`.
 * Do not make direct changes to the file.
 */

export interface paths {
  '/api/auth/status': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Web auth availability + signup posture (no auth required) */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Auth status */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AuthStatusResponse'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/github/device/start': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Start the GitHub device flow for the current web user */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Device + user codes */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['GithubDeviceStartResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Device flow not configured or failed */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/github/device/poll': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Poll the GitHub device flow once for the current web user */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: {
        content: {
          'application/json': components['schemas']['GithubDevicePollBody'];
        };
      };
      responses: {
        /** @description Poll status */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['GithubDevicePollResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Device flow not configured or failed */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/github': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** GitHub connection status for the current web user */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Connection status */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['GithubConnectionStatus'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    /** Disconnect the current web user’s GitHub identity */
    delete: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Disconnected */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['GithubDisconnectResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/providers': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** The install's AI credential catalog and each agent's credential state */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The connectable vendors, and the agent credential matrix for the install's chosen credentials. The credentials and defaults themselves are `GET /api/credential/list`. */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderKeyListResponse'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/providers/{provider}/{name}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    /** Store an API key as a named credential of the install */
    put: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          provider: string;
          name: string;
        };
        cookie?: never;
      };
      requestBody?: {
        content: {
          'application/json': components['schemas']['ProviderKeySetBody'];
        };
      };
      responses: {
        /** @description Key stored (encrypted); the response carries no secret value */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderKeySetResponse'];
          };
        };
        /** @description Unknown provider, invalid name or empty key */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change stored credentials */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    post?: never;
    /** Remove a named credential of the install */
    delete: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          provider: string;
          name: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Whether a credential was removed. A default that names it stays, so the runs it covers refuse. */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderKeyDeleteResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change stored credentials */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/providers/{provider}/oauth/start': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Begin a subscription (OAuth) login, stored under a name when it completes */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          provider: string;
        };
        cookie?: never;
      };
      requestBody?: {
        content: {
          'application/json': components['schemas']['ProviderOAuthStartBody'];
        };
      };
      responses: {
        /** @description Login session started (mode + URL/user-code) */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderOAuthStartResponse'];
          };
        };
        /** @description Provider does not support subscription login, or the name is not valid */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change stored credentials */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/providers/{provider}/oauth/poll': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Poll a subscription login session (submit pasted code for manual flows) */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          provider: string;
        };
        cookie?: never;
      };
      requestBody?: {
        content: {
          'application/json': components['schemas']['ProviderOAuthPollBody'];
        };
      };
      responses: {
        /** @description Poll status */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderOAuthPollResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change stored credentials */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/me/ai-prefs': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Get the current web user’s AI preferences (tiers/aliases/default assistant) */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The user’s stored prefs (raw per-user layer, not merged with config), and each one that cannot be used */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserAiPrefsWithProblems'];
          };
        };
        /** @description Web auth required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/auth/me/ai-prefs/tiers': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    /** Update the current web user’s model-tier presets (per-key merge; null unsets) */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateUserTiersBody'];
        };
      };
      responses: {
        /** @description Updated prefs */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UpdatedUserAiPrefs'];
          };
        };
        /** @description Unknown provider or invalid effort */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/auth/me/ai-prefs/aliases': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    /** Update the current web user’s @custom aliases (per-key merge; null unsets) */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateUserAliasesBody'];
        };
      };
      responses: {
        /** @description Updated prefs */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UpdatedUserAiPrefs'];
          };
        };
        /** @description Invalid alias name, unknown provider, or invalid effort */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/auth/me/ai-prefs/default': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    /** Set (or clear with null) the current web user’s default assistant + default chat model (written atomically; omitted model clears any pin) */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateUserDefaultBody'];
        };
      };
      responses: {
        /** @description Updated prefs */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserAiPrefs'];
          };
        };
        /** @description Unknown provider */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/conversations': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List conversations */
    get: {
      parameters: {
        query?: {
          platform?: string;
          codebaseId?: string;
          /** @description `true` lists only conversations that belong to no project. Not with `codebaseId`. */
          withoutProject?: 'true' | 'false';
          mine?: 'true' | 'false';
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ConversationListResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    /** Create a new conversation */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: {
        content: {
          'application/json': components['schemas']['CreateConversationBody'];
        };
      };
      responses: {
        /** @description Created conversation */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CreateConversationResponse'];
          };
        };
        /** @description Bad request, or no provider is installed or set as the default (`refusal.code`) */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  error: string;
                  refusal: {
                    /** @enum {string} */
                    code: 'no_default_provider' | 'no_provider_installed';
                  };
                }
              | components['schemas']['Error'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/conversations/{id}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Get a conversation by platform conversation ID */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Conversation */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Conversation'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    /** Soft-delete a conversation */
    delete: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Deleted */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['SuccessResponse'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    options?: never;
    head?: never;
    /** Update a conversation (title) */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateConversationBody'];
        };
      };
      responses: {
        /** @description Updated */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['SuccessResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/conversations/{id}/messages': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List message history for a conversation */
    get: {
      parameters: {
        query?: {
          /** @description Page size, 1 to 500, default 200. */
          limit?: number;
        };
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Message list */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['MessageListResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/conversations/{id}/message': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Send a message (JSON or multipart with file uploads)
     * @description Accepts `application/json` with `{ message: string }` or `multipart/form-data` with a `message` field and optional file attachments (max 5 files, 10 MB each).
     */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['SendMessageBody'];
          'multipart/form-data': components['schemas']['SendMessageMultipartBody'];
        };
      };
      responses: {
        /** @description Accepted */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['DispatchResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/conversations/{id}/cancel': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Stop the in-flight chat reply
     * @description Aborts the provider call of the reply `turnId` names, the id its dispatch returned, while that reply is in progress. The partial reply stays in the conversation, followed by a `chat_interrupted` marker message. Queued messages still run. `cancelled` is false when that reply is not in progress (it ended or has not started) or was already stopped; the conversation's current reply then keeps running.
     */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['CancelConversationBody'];
        };
      };
      responses: {
        /** @description Whether a reply was stopped */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CancelConversationResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Identity backend unavailable */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Every registered project, with the project that stands for a remote several share and what is wrong with a checkout */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CodebaseListResponse'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/{id}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Get a codebase by ID */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Codebase */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Codebase'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/base-branch': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Inspect the remote default without registering a project */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['InspectBaseBranchBody'];
        };
      };
      responses: {
        /** @description Base branch inspection */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['InspectBaseBranchResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/{id}/env': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List env vars for a codebase */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Env vars for codebase */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CodebaseEnvVarsResponse'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    /** Set (upsert) an env var for a codebase */
    put: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: {
        content: {
          'application/json': components['schemas']['SetEnvVarBody'];
        };
      };
      responses: {
        /** @description Env var set */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['EnvVarMutationResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change project variables */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/{id}/env/{key}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    /** Delete an env var from a codebase */
    delete: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
          key: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Env var deleted */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['EnvVarMutationResponse'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change project variables */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflows': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List available workflows */
    get: {
      parameters: {
        query: {
          /** @description A path inside a registered project. The route acts on that project's root. Missing is 400 CWD_REQUIRED; in no registered project, 400 INVALID_CWD. */
          cwd: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowListResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowBadRequest'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/runs/attention': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List or count the attention queue */
    get: {
      parameters: {
        query?: {
          project?: string;
          all?: 'true' | 'false';
          label?: string | string[];
          sort?: string;
          countBy?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The items in scope, or their counts when countBy is given */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['RunsNeedingAttentionResponse']
              | components['schemas']['AttentionQueueCountsResponse'];
          };
        };
        /** @description Bad request, or a project name several projects share (`refusal.candidates`) */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  error: string;
                  refusal: {
                    /** @enum {string} */
                    code: 'project_ambiguous';
                    message: string;
                    candidates: {
                      id: string;
                      name: string;
                    }[];
                  };
                }
              | components['schemas']['Error'];
          };
        };
        /** @description No project matches `project` */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: string;
              refusal: {
                /** @enum {string} */
                code: 'unknown_project';
                message: string;
              };
            };
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/get': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Read the open attention item a ref names */
    get: {
      parameters: {
        query: {
          /** @description The open attention item to read, by the ref the attention queue lists */
          ref: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionGetResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/answer': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Answer an attention queue item by its ref */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['AttentionAnswerInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionAnswerResult'];
          };
        };
        /**
         * @description - `answer_invalid`: The answer does not fit the item, so nothing was recorded. The message says why.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         *     - `takes_no_answer`: The item is open, but it is not a question that can be answered. item shows what it is.
         *     - `run_deleted`: The run behind the item was deleted, so nobody can act on the item.
         *     - `claim_held`: Another operator holds the item until claim.leaseEnds, so nothing was changed.
         *     - `already_answered`: The item was already answered differently, and that answer stands.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/withdraw': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Withdraw an ask, or the open waits, a completed run left, by its ref */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['AttentionWithdrawInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionWithdrawResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         *     - `takes_no_answer`: The item is open, but it is not a question that can be answered. item shows what it is.
         *     - `run_deleted`: The run behind the item was deleted, so nobody can act on the item.
         *     - `claim_held`: Another operator holds the item until claim.leaseEnds, so nothing was changed.
         *     - `not_withdrawable`: The item is a question a run is paused at, which cannot be withdrawn. Only an ask, or the open waits, that a completed run left can be.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/label': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Set or remove labels on the attention wait a ref names */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['AttentionLabelInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionLabelResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         *     - `takes_no_answer`: The item is open, but it is not a question that can be answered. item shows what it is.
         *     - `not_labelable`: The item is an ask a completed run left. Only a question a run is paused at carries labels.
         *     - `run_deleted`: The run behind the item was deleted, so nobody can act on the item.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/feed': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Wait until the attention items differ from a cursor or the timeout passes: on a change, return what changed, every open ref and the next cursor; on a timeout, only the next cursor */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['AttentionFeedInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionFeedResult'];
          };
        };
        /**
         * @description - `cursor_invalid`: The cursor is not one this install handed out. Leave out after to get the current set and a new cursor.
         *     - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionFeedRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionFeedRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/claim': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Claim an attention item by its ref, or renew the claim the caller holds */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['AttentionClaimInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionClaimResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         *     - `takes_no_answer`: The item is open, but it is not a question that can be answered. item shows what it is.
         *     - `run_deleted`: The run behind the item was deleted, so nobody can act on the item.
         *     - `claim_held`: Another operator holds the item until claim.leaseEnds, so nothing was changed.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/attention/release': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Release the claim the caller holds on an attention item */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['AttentionReleaseInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionReleaseResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         *     - `takes_no_answer`: The item is open, but it is not a question that can be answered. item shows what it is.
         *     - `run_deleted`: The run behind the item was deleted, so nobody can act on the item.
         *     - `claim_held`: Another operator holds the item until claim.leaseEnds, so nothing was changed.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/wait/signal': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Signal the event wait a ref names, with optional event data */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['WaitSignalInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WaitSignalResult'];
          };
        };
        /**
         * @description - `not_event_wait`: The ref names an item that is not an event wait, so it takes no signal.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description - `unknown_ref`: Nothing has this ref. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /**
         * @description - `run_deleted`: The run behind the item was deleted, so nobody can act on the item.
         *     - `item_closed`: The item is no longer open. closedAs says how it closed, when that is known.
         *     - `item_moved`: The pause the ref named is over, and its run now waits on something else. movedTo is the ref of that.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['AttentionRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/project/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Every registered project: its id, name and project key, any of which every operation that names a project takes, its kind, its checkout path and its base branch. The key is null for a project whose stored path gives it none. A row whose stored path is not absolute, or whose checkout no longer exists or cannot be read, is still listed and carries a problem: its kind (relative_path, missing_checkout or unreadable_checkout) and a message naming its repair. When several projects share a remote, the oldest stands for it and each other row names that project in duplicateOf */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/project/add': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Register a project: clone a repository URL, or register a local directory */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ProjectAddInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectAddResult'];
          };
        };
        /**
         * @description - `not_a_repository`: The path is in no git repository. Set folder to add it as a folder project; a repository project moves only to a checkout.
         *     - `registration_refused`: The URL or path given cannot be registered, or moved to, as asked. The message says why.
         *     - `base_branch_not_found`: The project's remote has no branch of this name or, with no remote, the repository has none. The message says how to choose another.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `kind_detection_failed`: Git could not say whether the path is a repository, so nothing was changed. The message gives Git's error.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['ProjectRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/project/rename': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Rename a registered project; with repository, also follow a repository its forge renamed or transferred, which rewrites the git remotes of its checkout */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ProjectRenameInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRenameResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `follow_refused`: The project cannot follow the repository given. Nothing was changed; the message says why.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /**
         * @description - `name_taken`: Another project already has this name.
         *     - `remote_held`: Another project already holds the repository given, so nothing was changed.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/project/move': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Move a registered project to another checkout path */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ProjectMoveInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectMoveResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `path_missing`: The path to move the project to does not exist.
         *     - `not_a_repository`: The path is in no git repository. Set folder to add it as a folder project; a repository project moves only to a checkout.
         *     - `registration_refused`: The URL or path given cannot be registered, or moved to, as asked. The message says why.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /**
         * @description - `path_held`: Another project already holds the checkout at this path, so the project was not moved.
         *     - `storage_would_move`: The new path would change where the project's worktrees or storage are, so the project was not moved.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `kind_detection_failed`: Git could not say whether the path is a repository, so nothing was changed. The message gives Git's error.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['ProjectRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/project/set': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Set a registered project's base branch, or let it follow the remote default */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ProjectSetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectSetResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `base_branch_invalid`: The base branch cannot be set on this project, for example because it is a folder project or the name is not valid. The message says why.
         *     - `base_branch_not_found`: The project's remote has no branch of this name or, with no remote, the repository has none. The message says how to choose another.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/project/remove': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Remove a project: its worktrees, its registration, and its managed clone */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ProjectRemoveInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRemoveResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /**
         * @description - `checkouts_held`: A run, a waiting start, or an open ask or wait holds one of the project's checkouts, or a run of the project has not ended. Nothing was removed. Wait for that work or release it, or use force.
         *     - `clone_holds_other_checkouts`: The project's managed clone holds another project's checkout. Nothing was removed. Remove that one first, or use force to remove the clone with it.
         *     - `clone_path_unreadable`: A path could not be read, so whether it lies inside the project's managed clone is not known. Nothing was removed. Make the path readable, or remove its registration.
         *     - `active_containers`: Container environments of the project remain, so the project is kept. Clean them up, then remove the project again. Worktrees already removed stay removed.
         *     - `active_worktrees`: A worktree of the project was still active when its registration was to be deleted, so the project is kept. Remove it again. Worktrees already removed stay removed.
         *     - `registration_changed`: The registration of a worktree changed, or another process is removing it, so the project is kept. Remove it again once that has settled. Worktrees already removed stay removed.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `worktree_cleanup_failed`: A worktree could not be removed, so the project and that worktree's record are kept. The message gives the cause, names any worktree already removed, and says when part of this one may be gone and where the rest is. Resolve the cause, then remove the project again.
         *     - `workspace_retained`: The project's registration is deleted, but its managed clone, or the link to its checkout, could not be removed from disk. Remove what the message names by hand; of a link, only the link.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['ProjectRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflow/validate': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Check a project's workflows, or one by name, as the files are in a checkout now: each problem with its workflow, node, field and how to fix it, and in checked the commit and the uncommitted files it read. Nothing is started. A start normally reads the project's base branch with the uncommitted files of its registered checkout on top, so a workflow that is only committed on another branch, or only in another worktree, can pass here and not be what a start finds */
    get: {
      parameters: {
        query: {
          project: string;
          workflow?: string;
          checkout?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowValidateResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowValidateRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_checkout`: The checkout is no checkout of the project, or the project's registered one cannot be used. The message says which.
         *     - `unknown_workflow`: No workflow has this name. suggestions lists those that come close, available all of them.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowValidateRefusalError'];
          };
        };
        /** @description - `config_refused`: A config file the check reads cannot be used. The message says what is wrong. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowValidateRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/start/retry': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Start a refused binding start again from the start it recorded, or start the kept messages an event binding refused for one fault, each once */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['StartRetryInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRetryResult'];
          };
        };
        /**
         * @description - `binding_required`: The receipt refused several starts. refused lists their bindings; name the one to retry as binding.
         *     - `no_message_fault`: sameFault was asked, but the binding refused no message for a fault attention groups messages by, so there are no others. Retry the start alone.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRetryRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRetryRefusalError'];
          };
        };
        /** @description - `unknown_start`: No start and no receipt has this id. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRetryRefusalError'];
          };
        };
        /**
         * @description - `not_refused`: The receipt has no refused start left to retry, or the binding named is not a refused one that can be read.
         *     - `not_retryable`: The refused start cannot be started again: neither it nor its message was kept, the message cannot be mapped now, or the trigger file that made it was removed or changed since. The message says what to do instead.
         *     - `refused_again`: The retry was recorded and refused again. reason gives the current cause; fix it, then retry the start startId names.
         *     - `start_unreadable`: The start is recorded, but it cannot be read, so nothing runs it until it is repaired. startId names it; do not start it again.
         *     - `start_not_prepared`: The start is recorded, but a fault stopped its preparation, so it did not begin. It waits and can be tried again; do not start it again. reason gives the fault, and retry says who tries it again, the command that does, and with notBefore the time before which nobody does.
         *     - `not_grantable`: grant was asked for a start that cannot be granted one more. Only a start refused at a start limit that still stops its item can be, once. Nothing was written; the message says why.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRetryRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/start/withdraw': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Withdraw a start that has not run: one not yet prepared, such as one a hold keeps, one waiting in its queue, whose captured source is removed, or a refused one that stops no item or that a later run on its item did not answer, which leaves attention */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['StartWithdrawInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartWithdrawResult'];
          };
        };
        /**
         * @description - `binding_required`: The receipt has several starts a withdrawal could be for. bindings lists them; name one as binding.
         *     - `no_message_fault`: sameFault was given, but the start is no message on no item that its binding refused for a named fault, so nothing was withdrawn. Withdraw it without sameFault.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartWithdrawRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartWithdrawRefusalError'];
          };
        };
        /** @description - `unknown_start`: No start and no start receipt has this id, or the receipt has no such binding. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartWithdrawRefusalError'];
          };
        };
        /**
         * @description - `not_queued`: Nothing is left to withdraw under this id. The message says where the start stands.
         *     - `stops_item`: The start was refused and stops its item, with no later run there, so it was not withdrawn. Retry it, or end the item. The message says how, and when the start cannot be retried.
         *     - `preparing`: A process is preparing the start, or took it during the withdrawal, so nothing was withdrawn. The message says what to do.
         *     - `start_unreadable`: The start is recorded, but it cannot be read, so nothing runs it until it is repaired. startId names it; do not start it again.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartWithdrawRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/start/recover-preparation': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Put a start whose preparation owner has stopped back to pending, so its host's next drain prepares it, while that owner is still the one recorded */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['StartRecoverPreparationInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRecoverPreparationResult'];
          };
        };
        /**
         * @description - `binding_required`: The receipt made several starts. bindings lists them; name the one stuck in preparation as binding.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRecoverPreparationRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRecoverPreparationRefusalError'];
          };
        };
        /** @description - `unknown_start`: No start and no start receipt has this id. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRecoverPreparationRefusalError'];
          };
        };
        /** @description - `owner_changed`: The start is not being prepared under the owner named, so nothing was reset. Read the start again for who prepares it now. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['StartRecoverPreparationRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/trigger/retry-hand-off': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Hand a stopped run's end on to the trigger files that did not read when it completed */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['TriggerRetryHandOffInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TriggerRetryHandOffResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TriggerRetryHandOffRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TriggerRetryHandOffRefusalError'];
          };
        };
        /** @description - `unknown_ref`: The ref is not the ref of a stopped item, or no run has the id in it. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TriggerRetryHandOffRefusalError'];
          };
        };
        /**
         * @description - `not_incomplete`: The run's stop lists no trigger file that could not be read, so there is no hand-off to finish.
         *     - `not_handed_on`: No listed trigger file could be handed on, and nothing was written. files says why for each: it still cannot be read, or it waits for the run's open asks.
         *     - `end_unreadable`: The run's end cannot be read again from its recorded workflow, so nothing was handed on. The message gives the cause.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TriggerRetryHandOffRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/event/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List each project's event bindings with the workflow it starts, whether it is observed or delivered, when it was last read and what is wrong with it; its clock rules with their next and last time; its attention rules with their last start and how many open entries wait, not counting any the last start was told of; its fire-only bindings with the command that starts each; and the watchers that run them */
    get: {
      parameters: {
        query?: {
          project?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['EventListResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['EventListRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['EventListRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/cancel': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Cancel a run that has not ended, by run id or by item */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunCancelInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunCancelResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunCancelRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunCancelRefusalError'];
          };
        };
        /**
         * @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.
         *     - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunCancelRefusalError'];
          };
        };
        /**
         * @description - `item_unreadable`: A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.
         *     - `no_run`: No run of the item is in a state this operation acts on. runs lists the item's runs.
         *     - `several_runs`: Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.
         *     - `not_running`: The run has already ended, so there is nothing to cancel. Abandon a failed run to discard it.
         *     - `starting`: The run has not started its work, but a process is starting it, or it started during the cancel. Cancel it again once it runs.
         *     - `no_owner_answered`: No process on this host answered for the run, so it was not changed. Once its process is known to be gone, abandon the run.
         *     - `not_stopped`: A process of the run or of a sub-run, or the run's container, could not be confirmed stopped, so the run is not recorded cancelled. Its process may already have been stopped. The message says what to do; next is abandon when that is the step once its process is gone.
         *     - `some_refused`: With all, at least one run was refused. What was done to the other runs stands; refused gives each refused run with its own refusal.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunCancelRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/abandon': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Abandon a run: stop a live owner, record it cancelled, and release its worktrees, by run id or by item */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunAbandonInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunAbandonResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunAbandonRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunAbandonRefusalError'];
          };
        };
        /**
         * @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.
         *     - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunAbandonRefusalError'];
          };
        };
        /**
         * @description - `item_unreadable`: A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.
         *     - `no_run`: No run of the item is in a state this operation acts on. runs lists the item's runs.
         *     - `several_runs`: Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.
         *     - `not_running`: The run is completed, or cancelled with no worktree left to release, or its status changed during the abandon. Read its current status.
         *     - `not_stopped`: A process may still execute the run or a sub-run and could not be stopped from here, so the run was not abandoned. The message says what to do first.
         *     - `some_refused`: With all, at least one run was refused. What was done to the other runs stands; refused gives each refused run with its own refusal.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunAbandonRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/pause': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Request a pause of a running run before its next node, loop round or list item, by run id or by item */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunPauseInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunPauseResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunPauseRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunPauseRefusalError'];
          };
        };
        /**
         * @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.
         *     - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunPauseRefusalError'];
          };
        };
        /**
         * @description - `item_unreadable`: A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.
         *     - `no_run`: No run of the item is in a state this operation acts on. runs lists the item's runs.
         *     - `several_runs`: Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.
         *     - `not_running`: Only a running run can be paused, and this one is not running. The message says where it stands.
         *     - `sub_run`: The run is a sub-run, which runs inside a node of its root run. Pause the root run instead.
         *     - `no_owner_answered`: No process on this host answered for the run, so nothing would act on the pause. If its process is gone, resume the run or abandon it; only abandon it when it was asked to stop.
         *     - `owner_unreachable`: The run's process is on another host or runs as another user, so it cannot be asked from here. Pause the run from that host and user.
         *     - `some_refused`: With all, at least one run was refused. What was done to the other runs stands; refused gives each refused run with its own refusal.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunPauseRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/resume': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Resume a failed, paused or ownerless running run, by run id or by item; answers once it continues */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunResumeInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunResumeResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunResumeRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunResumeRefusalError'];
          };
        };
        /**
         * @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.
         *     - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunResumeRefusalError'];
          };
        };
        /**
         * @description - `item_unreadable`: A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.
         *     - `no_run`: No run of the item is in a state this operation acts on. runs lists the item's runs.
         *     - `several_runs`: Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.
         *     - `not_resumable`: The run's status or record does not allow a resume. restartCommand, when present, starts the run again from its record.
         *     - `awaiting_answer`: The run is paused at a question that needs an answer. Answer it instead of resuming the run.
         *     - `live_owner`: A process on this host still holds the run: it executes it, is pausing or ending it, or is another resume of it. Resume again once that process lets the run go.
         *     - `owner_unreachable`: The run's process is on another host, runs as another user or could not be reached, so it may still be running. The message says what to do.
         *     - `already_continuing`: Another process claimed the run first and is continuing it.
         *     - `resource_busy`: The run's resource is full, or a queued start has priority on it. holderRunId names the run that holds it, when one does. state says what the run stays as: waiting keeps its place and continues by itself once there is room.
         *     - `item_held`: Another run of the same workflow, which holderRunId names, holds the run's item. Resume again once that run lets it go.
         *     - `checkout_held`: Another run, which holderRunId names, took the run's checkout after it failed. Resume again once that run ends.
         *     - `run_limit_full`: The install's run limit is full. Resume again once another run ends.
         *     - `held`: Holds keep the failed run from starting its work again. holds lists each one; withdraw them, or allow the project or item through.
         *     - `run_files_retired`: Retention removed the run's workflow source, artifacts and log, so it cannot be resumed. A restart needs only its record.
         *     - `checkout_released`: The run's worktree was removed (gone is true) or is being removed (gone is false), and a resume can work again only if that removal fails. restartCommand, when present, starts the run, or its parent, again once it has ended; message says what else does.
         *     - `checkout_missing`: The run's working path, which path names, does not exist on this host. restartCommand, when present, starts the run, or its parent, again once it has ended; message says what else does.
         *     - `checkout_unlinked`: Git does not link the run's worktree to the project's repository: the project's folder moved, the link broke, or the project points at another clone. The run is unchanged. message says how to repair it; then resume again.
         *     - `checkout_unverified`: Whether the run's worktree belongs to the project's repository could not be checked, as when git timed out. The run is unchanged. message gives the cause; resume again.
         *     - `ai_not_ready`: The run's AI configuration cannot be used, or a login it needs is missing. The run is unchanged. message gives the cause; resume again once it is repaired.
         *     - `source_unavailable`: The run's stored workflow source is gone or cannot be used, so the run cannot be resumed. A paused or running run is now failed. restartCommand, when present, starts it again.
         *     - `other_home`: The run belongs to another Archon home on the same database, which has its workflow files. The run is unchanged. host, when present, names the machine it last ran on; resume it there.
         *     - `source_home_unknown`: The run's workflow files are not on this machine, and the run, which an older version started, does not say which machine has them. The run is unchanged. Resume it on the machine that started it, or abandon it if the files are gone.
         *     - `requirement_unmet`: The run's workflow requires a connection, which requirement names, and the user the run runs as, runAsUserId, has no usable one. The run is unchanged. Resume again once that user has connected.
         *     - `not_continuable_here`: This surface cannot continue the run; reason says why. The run is unchanged. message says what to do: when the server answers this, resume the run on the host that runs it; when the CLI does, fix the cause and resume again, or start the run again.
         *     - `some_refused`: With all, at least one run was refused. What was done to the other runs stands; refused gives each refused run with its own refusal.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunResumeRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/restart': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Start a stopped run again from its record, by run id or by item: its workflow, message, inputs, definitions, item, base branch and checkout hand-off */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunRestartInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRestartResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRestartRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRestartRefusalError'];
          };
        };
        /**
         * @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.
         *     - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRestartRefusalError'];
          };
        };
        /**
         * @description - `item_unreadable`: A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.
         *     - `no_run`: No run of the item is in a state this operation acts on. runs lists the item's runs.
         *     - `several_runs`: Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.
         *     - `not_terminal`: The run has not ended. Resume it, or abandon it before restarting it.
         *     - `sub_run`: The run is a sub-run, which would run outside its parent if it were restarted alone. Restart the parent, or the top run when the parent is a sub-run too; the message says what starts the work again when the parent cannot be restarted.
         *     - `pr_head`: The run was started on a pull request's head, which a restart cannot fetch. Start it again with a new event its binding matches, or, when no binding started it, with a new request on that pull request, made as the first one was (a comment there, or runStart with pullRequest).
         *     - `source_unreadable`: The run's record of its workflow source cannot be read, so where it was meant to start is not known. Start its work again with a new run of its workflow that supersedes it (runStart with supersedes).
         *     - `source_missing`: The path the run read its workflow from is no longer a directory.
         *     - `project_missing`: The run's project no longer exists.
         *     - `no_start_user`: Neither the caller nor the run names a user to start it as. The message says how to name one.
         *     - `refused`: The start was recorded, but preparation or admission did not accept it, so it does not run. reason gives the cause; fix it, then do what the message says.
         *     - `start_unreadable`: The start is recorded, but it cannot be read, so nothing runs it until it is repaired. startId names it; do not start it again.
         *     - `start_not_prepared`: The start is recorded, but a fault stopped its preparation, so it did not begin. It waits and can be tried again; do not start it again. reason gives the fault, and retry says who tries it again, the command that does, and with notBefore the time before which nobody does.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRestartRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/start': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Start a workflow run in a project: recorded as a start the host admits, queues or refuses; answers with the run once admitted */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunStartInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunStartResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `missing_inputs`: The workflow requires inputs that got no value. inputs names them. One of them may be the input that message fills; the refusal then says how to give a message and what to write.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunStartRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunStartRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_workflow`: The start found no workflow of this name, or its definition does not load. The message says where the start looked.
         *     - `unknown_run`: configFromRun names no run in the project, or several. Give the run's full id.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunStartRefusalError'];
          };
        };
        /**
         * @description - `continuation_refused`: The run that adopt or supersedes names cannot be continued by this start. The message says why.
         *     - `refused`: The start was recorded, but preparation or admission did not accept it, so it does not run. reason gives the cause; fix it, then do what the message says.
         *     - `start_unreadable`: The start is recorded, but it cannot be read, so nothing runs it until it is repaired. startId names it; do not start it again.
         *     - `start_not_prepared`: The start is recorded, but a fault stopped its preparation, so it did not begin. It waits and can be tried again; do not start it again. reason gives the fault, and retry says who tries it again, the command that does, and with notBefore the time before which nobody does.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunStartRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/end-turn': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Record a request to end a running run's stalled turns, discarding their unfinished work, without cancelling the run; by run id or by item */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunEndTurnInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndTurnResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndTurnRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndTurnRefusalError'];
          };
        };
        /**
         * @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it.
         *     - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndTurnRefusalError'];
          };
        };
        /**
         * @description - `item_unreadable`: A run of the item cannot be read, so which run to act on is not known. runIds lists the unreadable ones; name a run by its id instead.
         *     - `no_run`: No run of the item is in a state this operation acts on. runs lists the item's runs.
         *     - `several_runs`: Several runs of the item match. runs lists them; name one by its id, or ask for all where the operation takes it.
         *     - `not_running`: The run is not running, or it stopped before the request was recorded, so it has no turn to end.
         *     - `nothing_stalled`: The run has no stalled tool call or background work to end.
         *     - `unreadable_attention`: The run's record of its stalls cannot be read, so no request was recorded. Inspect the run.
         *     - `stalls_changed`: The run's stalls are no longer the ones the request named, so no request was recorded. Read them again, then confirm them.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndTurnRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/release-container': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Retry the removal of an ended run's managed container that its own teardown left behind */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunReleaseContainerInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunReleaseContainerResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunReleaseContainerRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunReleaseContainerRefusalError'];
          };
        };
        /** @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunReleaseContainerRefusalError'];
          };
        };
        /**
         * @description - `not_ended`: The run has not ended. Its owner removes the container when it ends.
         *     - `no_container`: The run ran in no managed container, or its container is already removed.
         *     - `not_leaked`: The container is kept on purpose: no removal of it has failed.
         *     - `not_released`: The removal failed again, and attention keeps listing the container. The message gives the cause.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunReleaseContainerRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/end-processes': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** End the processes an ended run left running, all that attention lists for it or some of them */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunEndProcessesInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndProcessesResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndProcessesRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndProcessesRefusalError'];
          };
        };
        /** @description - `unknown_run`: No run has this id. It may be the id of a start that still waits; the message then says how to withdraw it. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndProcessesRefusalError'];
          };
        };
        /**
         * @description - `not_ended`: The run has not ended, so its processes are its own.
         *     - `none_listed`: Attention lists no process this run left.
         *     - `not_listed`: A process id you gave is not one attention lists for this run. None was signalled.
         *     - `unreadable`: Archon cannot read which processes are left, so none was signalled. The message gives the cause.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunEndProcessesRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/get': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Read one run, or a start that has no run yet: why it ended, what each node did, what it waits for and needs, what it returned and spent, and where its checkout is */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunGetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunGetResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunGetRefusalError'];
          };
        };
        /** @description - `unknown_run`: No run has this id. When a start had it, start and the message say how that start ended. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunGetRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** List runs, newest start first, a page at a time: every run, those in some statuses, or the failed ones nobody took over */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunListInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunListResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunListRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunListRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/list-ended': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** List the runs that ended since a time: those that failed, by status or by the boolean outcome they completed with, each with why, or those that completed with one named outcome */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunListEndedInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunListEndedResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunListEndedRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunListEndedRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/delete-old': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Delete ended runs older than a number of days, with their files, and prune state revisions older than that; lists them without yes */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunDeleteOldInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunDeleteOldResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunDeleteOldRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunDeleteOldRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `removal_incomplete`: Part of the removal was done and part could not be. result says what was already removed and what stays; the message gives the cause.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['RunDeleteOldRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/remove-orphan-files': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Remove the files of runs the store has no row for; lists them without yes, and refuses to remove while another store history shares the home */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunRemoveOrphanFilesInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRemoveOrphanFilesResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRemoveOrphanFilesRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRemoveOrphanFilesRefusalError'];
          };
        };
        /** @description - `other_store_history`: This Archon home also holds another store's history, which others names, and its runs' files would read as orphans. Nothing was removed. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRemoveOrphanFilesRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `removal_incomplete`: Part of the removal was done and part could not be. result says what was already removed and what stays; the message gives the cause.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['RunRemoveOrphanFilesRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/run/retire-files': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Remove the files and streamed provider events of runs that ended more than retention.days ago, keeping their rows; lists them without yes */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RunRetireFilesInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRetireFilesResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRetireFilesRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRetireFilesRefusalError'];
          };
        };
        /** @description - `retention_off`: Run-file retention is off in the install config (retention.days is false), so no files were checked or removed. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRetireFilesRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `removal_incomplete`: Part of the removal was done and part could not be. result says what was already removed and what stays; the message gives the cause.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['RunRetireFilesRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/node-session/reset': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Delete a workflow's persisted per-node provider sessions in one scope, or in every scope */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['NodeSessionResetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['NodeSessionResetResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['NodeSessionResetRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['NodeSessionResetRefusalError'];
          };
        };
        /** @description - `unknown_scope`: No conversation the caller can reach has this id. While conversations are private, only the operator can reset an item scope. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['NodeSessionResetRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/config-set': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Set the run config one item, or every open item of a project, runs on from its next start */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemConfigSetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemConfigSetResult'];
          };
        };
        /**
         * @description - `config_invalid`: The config file cannot be used as a run config. Nothing was written; the message says why.
         *     - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemConfigSetRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemConfigSetRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemConfigSetRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/order': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Order an issue or pull request by its URL: fires its project's registered order binding, as a fire of that file by hand would, unless the item is already in work */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemOrderInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemOrderResult'];
          };
        };
        /**
         * @description - `url_unresolved`: The URL could not be read as an issue or a pull request. The message gives the reason.
         *     - `wrong_subject`: The repository's binding takes orders for issues or for pull requests, and the URL names the other kind.
         *     - `undeclared_input`: inputs names an input the binding does not accept. accepts lists those it does.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemOrderRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemOrderRefusalError'];
          };
        };
        /** @description - `unknown_repository`: The URL's repository, or the checkout its binding starts in, is not a registered project. Register it first. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemOrderRefusalError'];
          };
        };
        /**
         * @description - `no_order_binding`: No registered binding takes orders for the repository. The message says how to register one.
         *     - `several_order_bindings`: Several registered bindings take orders for the repository, so which one is meant is not known. Keep only one.
         *     - `item_open`: The item is already in work. standing says where it stands, and startId and receiptId name a start on it that still waits to be prepared. The message says what frees the item.
         *     - `binding_unusable`: The repository's binding was found, but it cannot start the item. The message says what to fix.
         *     - `refused`: The start was recorded, but preparation or admission did not accept it, so it does not run. reason gives the cause; fix it, then do what the message says.
         *     - `start_unreadable`: The start is recorded, but it cannot be read, so nothing runs it until it is repaired. startId names it; do not start it again.
         *     - `start_not_prepared`: The start is recorded, but a fault stopped its preparation, so it did not begin. It waits and can be tried again; do not start it again. reason gives the fault, and retry says who tries it again, the command that does, and with notBefore the time before which nobody does.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemOrderRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/title-set': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Set what an item is called, writing the item on first use */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemTitleSetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemTitleSetResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/priority-set': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Give an item priority, writing the item on first use: its queued starts, and those of items part_of it, go first */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemPrioritySetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemPrioritySetResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/priority-withdraw': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Withdraw an item's own priority, and read what it still has through the items it is part_of */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemPriorityWithdrawInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemPriorityWithdrawResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemPriorityWithdrawRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemPriorityWithdrawRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemPriorityWithdrawRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/change-record': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Record the change proposed for an item, such as its pull request URL, writing the item on first use; recording again replaces it */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemChangeRecordInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemChangeRecordResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemChangeRecordRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemChangeRecordRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemChangeRecordRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/merge-record': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Record that an item's change merged, as the forge reported it; recorded once, a second report keeps the first, and the item's pull request reads as merged when the report names it */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemMergeRecordInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemMergeRecordResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemMergeRecordRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemMergeRecordRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemMergeRecordRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/end': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** End an item: nothing more will happen on it, so it rests and the refused starts already on it leave attention, until a new step, start or resume opens it; a run that failed with an unknown outcome stays listed and keeps it failed until it is resumed or abandoned */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemEndInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemEndResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemEndRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemEndRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemEndRefusalError'];
          };
        };
        /** @description - `item_active`: A run, a queued start, an ask or a wait on the item is still open. blocker names it; settle it first. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemEndRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/item/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** List a project's items, run or not, by where they stand now, most recently active first; without state, every item not done or resting */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['ItemListInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemListResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemListRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemListRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/ruling/record': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Record a ruling on an item, a decision made without a question being asked, and name the waiting starts it will not reach */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RulingRecordInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingRecordResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingRecordRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingRecordRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingRecordRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/ruling/withdraw': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Withdraw a ruling, keeping its record, and name the waiting starts the withdrawal will not reach */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['RulingWithdrawInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingWithdrawResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingWithdrawRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingWithdrawRefusalError'];
          };
        };
        /** @description - `unknown_ruling`: No ruling has this id. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingWithdrawRefusalError'];
          };
        };
        /** @description - `already_withdrawn`: The ruling was already withdrawn. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RulingWithdrawRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/landing/record': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Record the branch an item's change lands on, first creating it on the project's remote from a start point when one is given */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['LandingRecordInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LandingRecordResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         *     - `unknown_start_point`: The start point given as from names no commit in the project. Nothing was created or recorded.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LandingRecordRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LandingRecordRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LandingRecordRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `create_failed`: The branch could not be created on the project's remote, so nothing was recorded. The message gives the cause.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['LandingRecordRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/link/record': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Record a directed link from one item of a project to another */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['LinkRecordInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkRecordResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `self_link`: Both keys name the same item. A link joins two different items.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkRecordRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkRecordRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkRecordRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/link/withdraw': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Withdraw a link between items, keeping its record */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['LinkWithdrawInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkWithdrawResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkWithdrawRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkWithdrawRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_link`: No link has this id.
         *     - `outside_project`: The link is from an item outside the named project, so it was not ended.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkWithdrawRefusalError'];
          };
        };
        /** @description - `already_ended`: The link was already ended. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['LinkWithdrawRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/capacity/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List each resource's limit, where it comes from, its holders, the paused runs waiting for it and its queue, and every provider attempt that holds capacity, with its id and owner */
    get: {
      parameters: {
        query?: {
          resource?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityRefusalError'];
          };
        };
        /** @description - `config_refused`: The install config cannot be used, or changed as asked. Nothing was written; the message says what is wrong. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/capacity/set': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Set how many runs a resource admits at once, and admit the starts that now fit */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['CapacitySetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacitySetResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityRefusalError'];
          };
        };
        /** @description - `config_refused`: The install config cannot be used, or changed as asked. Nothing was written; the message says what is wrong. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/capacity/release': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Release a provider attempt's capacity held by a process this host cannot prove gone */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['CapacityReleaseInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityReleaseResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityReleaseRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityReleaseRefusalError'];
          };
        };
        /** @description - `unknown_attempt`: No provider attempt with this id holds capacity. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityReleaseRefusalError'];
          };
        };
        /** @description - `owner_running`: The attempt's process on this host may still be running, so its capacity was not released. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CapacityReleaseRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/tracker/release': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Let go of a tracked project's pass held by a process this host cannot prove gone */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['TrackerReleaseInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TrackerReleaseResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TrackerReleaseRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TrackerReleaseRefusalError'];
          };
        };
        /** @description - `untracked_project`: The itemTracker config does not list this project. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TrackerReleaseRefusalError'];
          };
        };
        /** @description - `owner_running`: The process on this host that holds the project's pass may still be running, so the pass was not released. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['TrackerReleaseRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/isolation/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List every project's active worktrees and the container environments */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/isolation/cleanup-stale': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Remove eligible worktrees inactive for a number of days, and containers created that long ago */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['IsolationCleanupStaleInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationCleanupStaleResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/isolation/cleanup-merged': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Remove merged worktrees, and ended runs' worktrees whose commits are all on the remote */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['IsolationCleanupMergedInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationCleanupMergedResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/isolation/complete': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Remove a branch's worktree and local branch, keeping its remote branch */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['IsolationCompleteInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationCompleteResult'];
          };
        };
        /**
         * @description - `not_a_worktree`: The branch's environment is not a worktree but, for example, a container. Nothing was removed.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description - `unknown_branch`: No active environment has this branch. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /**
         * @description - `branch_ambiguous`: Several active environments have this branch, so which one is meant is not known. Nothing was removed.
         *     - `completion_blocked`: The completion checks, or something that holds the checkout, keep the branch. blockers lists each reason; force overrides them all.
         *     - `not_removable`: The worktree is not this install's to remove, with or without force: its ownership cannot be proved, or a platform that is not registered here created it. The message says which.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['IsolationRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `removal_incomplete`: The removal stopped part way. The message says what was removed and what stays; once that is cleared, completing the branch again finishes it.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['IsolationRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/backup/create': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Back up the install's database and operator files to a directory */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['BackupCreateInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupCreateResult'];
          };
        };
        /**
         * @description - `destination_inside_home`: The destination is inside the Archon home, where deleting the home would delete the backup too, or inside something the backup copies. Choose a directory outside the home; insideHome allows only the first.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /**
         * @description - `store_not_copyable`: The install's store is PostgreSQL or the file store, which Archon cannot copy or replace consistently. store says which; back up PostgreSQL with its own tools.
         *     - `store_absent`: The install has no database yet, so there is nothing to back up or compact.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `copy_failed`: The database copy failed or did not pass its check, so it was discarded. A restore changed nothing in the home. verdict is what the check reported, when it ran.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['BackupRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/backup/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List the backups of the install in a directory */
    get: {
      parameters: {
        query: {
          from: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description - `destination_missing`: The directory to list does not exist. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/backup/restore': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Restore the install from a backup (refused while a server holds the store) */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['BackupRestoreInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRestoreResult'];
          };
        };
        /**
         * @description - `backup_unreadable`: The directory is not a backup, or its manifest cannot be read. reason says which.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description - `backup_missing`: There is no directory at the backup path. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /**
         * @description - `store_not_copyable`: The install's store is PostgreSQL or the file store, which Archon cannot copy or replace consistently. store says which; back up PostgreSQL with its own tools.
         *     - `backup_incomplete`: Parts of the backup are missing or differ from its manifest, so nothing was restored. missing lists them.
         *     - `server_running`: The Archon server runs for this home and holds its store. Stop it, then try again after the wait the message gives.
         *     - `waker_may_run`: A waker may still open the store. record says what shows it, and the message says how to rule it out.
         *     - `install_held`: The install hold is set, and whether the process that set it still runs cannot be told. If none does, withdraw the hold and try again.
         *     - `runs_live`: The store records runs as live or waiting on a hold, and runs lists them. Wait for them to end, or abandon a run whose process is gone.
         *     - `store_in_use`: A process that no record names has the store open. Stop every Archon process that uses this home, then try again.
         *     - `store_unreadable`: The current store cannot be opened, so whether it records live runs is not known. reason gives the error, and the message says how to go on.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /**
         * @description - `copy_failed`: The database copy failed or did not pass its check, so it was discarded. A restore changed nothing in the home. verdict is what the check reported, when it ran.
         *
         *     Without a refusal: a server error.
         */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | components['schemas']['BackupRefusalError']
              | components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/backup/compact': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Compact the SQLite store (refused while a server holds the store) */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['BackupCompactInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupCompactResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /**
         * @description - `store_not_compactable`: The install's store is PostgreSQL or the file store, which Archon does not compact. store says which.
         *     - `store_absent`: The install has no database yet, so there is nothing to back up or compact.
         *     - `disk_insufficient`: The home's volume has less free space (freeBytes) than the rewrite needs (neededBytes). Free some space, then try again.
         *     - `server_running`: The Archon server runs for this home and holds its store. Stop it, then try again after the wait the message gives.
         *     - `waker_may_run`: A waker may still open the store. record says what shows it, and the message says how to rule it out.
         *     - `install_held`: The install hold is set, and whether the process that set it still runs cannot be told. If none does, withdraw the hold and try again.
         *     - `runs_live`: The store records runs as live or waiting on a hold, and runs lists them. Wait for them to end, or abandon a run whose process is gone.
         *     - `store_in_use`: A process that no record names has the store open. Stop every Archon process that uses this home, then try again.
         *     - `store_unreadable`: The current store cannot be opened, so whether it records live runs is not known. reason gives the error, and the message says how to go on.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['BackupRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/database/recreate-tables': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Recreate the engine tables the PostgreSQL database has lost, empty */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['DatabaseRecreateTablesInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['DatabaseRecreateTablesResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['DatabaseRecreateTablesRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['DatabaseRecreateTablesRefusalError'];
          };
        };
        /** @description - `store_not_postgresql`: The install does not use PostgreSQL, the only store this operation repairs. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['DatabaseRecreateTablesRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/hold/set': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Hold new runs on a project, an item in it, or with install the whole install: every new run on it waits. With untilItem the hold on the item ends by itself once that item has landed, and with untilPullRequest once that pull request has merged; attention asks (unmet_hold) when that can no longer happen, or the pull request cannot be read. Runs already running or paused continue: runPause, runCancel or runAbandon stops one. Keep the setId it returns: holdWithdraw with the same scope and that setId removes only this hold. With alreadySet true the hold, and its setId, are whoever set it first: do not withdraw it */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['HoldSetInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldSetResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_item`: The project has no item with this key.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /**
         * @description - `allowed`: The project or item is allowed through a broader hold. Withdraw that allow before setting a hold on it.
         *     - `waits_on_itself`: Items would wait on each other, so none could start. The message names each of them. Nothing was set.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/hold/allow': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Allow a project or an item through every broader hold that keeps it, but for a hold set with untilItem or untilPullRequest, which refuses the allow, then drain the queued starts it lets through on the hosts it can, which can start runs (drainedHosts) */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['HoldAllowInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldAllowResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /**
         * @description - `held`: The project or item is held itself, which an allow does not lift. Withdraw its own hold instead.
         *     - `not_held`: No broader hold keeps the project or item, so there is nothing to allow it through.
         *     - `conditional`: A hold set with untilItem or untilPullRequest keeps the project or item from above, and no allow lets work past one. Withdraw that hold by its setId instead.
         */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/hold/withdraw': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Withdraw the hold, or the allows, set on a project, an item in it, or with install the whole install, or the engine's hold on an ended run (run) whose host commands were not confirmed stopped, once they have stopped (with setId, only that set of the hold, the only way to withdraw one set with untilItem or untilPullRequest; without it, whoever set it), then drain the queued starts it lets through on the hosts it can, which can start runs (drainedHosts) */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['HoldWithdrawInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldWithdrawResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description - `unknown_project`: No registered project matches the one named. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description - `nothing_to_withdraw`: The scope has no hold or allow of its own, or no hold with the setId named. Without setId, a hold set with untilItem or untilPullRequest is left in place, and the message names it. Nothing was withdrawn. */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/hold/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Every hold on the install, a project or an item, every allow through one, and every hold the engine set on an ended run whose host commands were not confirmed stopped */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HoldRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/credential/use': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Set or clear the credential the install or a project spends for a vendor */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['CredentialUseInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialUseResult'];
          };
        };
        /**
         * @description - `project_ambiguous`: Several projects match the one named. candidates lists them; name one by its id.
         *     - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong.
         */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialRefusalError'];
          };
        };
        /**
         * @description - `unknown_project`: No registered project matches the one named.
         *     - `unknown_vendor`: No AI vendor has this id. The message lists the known ones.
         *     - `unknown_credential`: No credential is stored under this name for the vendor.
         */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/credential/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** The stored AI credentials, never a value, with the install's and each project's defaults */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/operator/whoami': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Who the caller acts as: the name or user id every write it makes records, and its role, which decides the operations it may use */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorWhoamiResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorWhoamiRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/operator-token/create': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Create a named operator token; the token is shown only in this answer */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['OperatorTokenCreateInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenCreateResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/operator-token/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List the live operator tokens by id and name, never the tokens themselves */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/operator-token/revoke': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Revoke an operator token; its next request is refused */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['OperatorTokenRevokeInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRevokeResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description - `unknown_token`: No live operator token has this id. It may already be revoked. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OperatorTokenRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/oauth-grant/list': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List the OAuth grants hosted MCP clients hold: who, which client, scopes and times, never a token */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantListResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantRefusalError'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/oauth-grant/revoke': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Revoke an OAuth grant; its access and refresh tokens are refused on their next use */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['OauthGrantRevokeInput'];
        };
      };
      responses: {
        /** @description Done, or nothing changed because it already was */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantRevokeResult'];
          };
        };
        /** @description - `input_invalid`: The input does not fit the operation. The message says what is missing or wrong. */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantRefusalError'];
          };
        };
        /** @description - `not_permitted`: The caller may not do this, and nothing was done. The message says who may, or what to ask for instead. */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantRefusalError'];
          };
        };
        /** @description - `unknown_grant`: The client holds no OAuth grant for the user. */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['OauthGrantRefusalError'];
          };
        };
        /** @description The body is not a JSON document */
        415: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UserLookupFailure'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/items': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Read an item: its runs, open questions and answers, oldest first */
    get: {
      parameters: {
        query: {
          project: string;
          key: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The item */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemRead'];
          };
        };
        /** @description Bad request, or a project name several projects share (`refusal.candidates`) */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  error: string;
                  refusal: {
                    /** @enum {string} */
                    code: 'project_ambiguous';
                    message: string;
                    candidates: {
                      id: string;
                      name: string;
                    }[];
                  };
                }
              | components['schemas']['Error'];
          };
        };
        /** @description No project matches `project` (`refusal`), or no item under that key in it */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  error: string;
                  refusal: {
                    /** @enum {string} */
                    code: 'unknown_project';
                    message: string;
                  };
                }
              | components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/items/window': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** A page of a project's items with a run started in a window, each read without usage coverage */
    get: {
      parameters: {
        query: {
          project: string;
          since?: string;
          until?: string;
          limit?: number | null;
          after?: string;
          /** @description Keep only the items whose standing.state is one of these, comma-separated (running, waiting, queued, failed, stopped, done, resting). With it the page comes most recently active first and the answer carries totals per state. Name it on every page; the cursor does not carry it. */
          states?: string;
          /** @description Keep only the items that count for this pack (standing.pack), by pack key. Ordered and counted as with states. Name it on every page. */
          pack?: string;
          /** @description true answers every item of the window in one answer, with next null. With states or pack, each page places every item of the window again, so a reader that wants them all reads them this way to place each once. Not with after or limit. */
          all?: 'true' | 'false';
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The page, with the cursor of the next one */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ItemWindow'];
          };
        };
        /** @description Bad request, a window or cursor that does not resolve, or a project name several projects share (`refusal.candidates`) */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  error: string;
                  refusal: {
                    /** @enum {string} */
                    code: 'project_ambiguous';
                    message: string;
                    candidates: {
                      id: string;
                      name: string;
                    }[];
                  };
                }
              | components['schemas']['Error'];
          };
        };
        /** @description No project matches `project` */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: string;
              refusal: {
                /** @enum {string} */
                code: 'unknown_project';
                message: string;
              };
            };
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/runs/attention/stream': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Stream the attention queue as server-sent events */
    get: {
      parameters: {
        query?: {
          project?: string;
          all?: 'true' | 'false';
          label?: string | string[];
          level?: 'quiet' | 'notices' | 'protocol';
        };
        header?: {
          'last-event-id'?: string;
        };
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description One event per attention stream line: data is the line as JSON, id is a cursor Last-Event-ID resumes from */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'text/event-stream': components['schemas']['AttentionStreamLine'];
          };
        };
        /** @description Bad request, or a project name several projects share (`refusal.candidates`) */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json':
              | {
                  error: string;
                  refusal: {
                    /** @enum {string} */
                    code: 'project_ambiguous';
                    message: string;
                    candidates: {
                      id: string;
                      name: string;
                    }[];
                  };
                }
              | components['schemas']['Error'];
          };
        };
        /** @description No project matches `project` */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': {
              error: string;
              refusal: {
                /** @enum {string} */
                code: 'unknown_project';
                message: string;
              };
            };
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/dashboard/runs': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List enriched workflow runs for the Command Center dashboard */
    get: {
      parameters: {
        query?: {
          /** @description Keep only the runs in one of these statuses, comma-separated (pending, running, completed, failed, cancelled, paused). The counts per status ignore it. */
          status?: string;
          codebaseId?: string;
          /** @description Keep only the runs whose workflow name, message, project name, item key or item title contains this text, or whose id starts with it. Every character is literal; the case of ASCII letters is ignored. */
          search?: string;
          after?: string;
          before?: string;
          /** @description Keep only the runs that ended at or after this time, an ISO date. */
          endedAfter?: string;
          /** @description Page size, 1 to 200, default 50. */
          limit?: number;
          offset?: number | null;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['DashboardRunsResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/dashboard/conversations': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Active and queued conversation processing in this server process
     * @description Background workflow runs bypass the conversation lock and are listed by /api/dashboard/runs.
     */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Conversations holding a processing slot or waiting for one */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ConversationProcessingResponse'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflows/runs': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List workflow runs */
    get: {
      parameters: {
        query?: {
          conversationId?: string;
          status?: components['schemas']['WorkflowRunStatus'];
          codebaseId?: string;
          /** @description Page size, 1 to 200, default 50. */
          limit?: number;
          mine?: 'true' | 'false';
          open?: 'true' | 'false';
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowRunListResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflows/runs/records': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * The records of several runs, without their events
     * @description For each run asked (`runId`, repeated, at most 100): its status, the terminal record's `returns`, every node invocation with a completed node's structured output (as `$NODE_OUTCOMES_FILE` lists them), each loop iteration it started with its bound and whether it completed, and the steps running now. `outputKey` and `resultKey` keep only the named top-level fields of each output and of the result. An id no run has is listed under `missing`; a run whose events do not fold is listed under `unreadable` and the others still read.
     */
    get: {
      parameters: {
        query: {
          /** @description A run id; repeat `runId` once per run, at most 100. */
          runId: string | string[];
          /** @description Keep only this top-level field of each node's structured output; repeat once per field. Absent: outputs whole. */
          outputKey?: string | string[];
          /** @description Keep only this top-level field of the run's result; repeat once per field. Absent: the result whole. */
          resultKey?: string | string[];
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['RunRecords'];
          };
        };
        /** @description Invalid query */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflows/runs/{runId}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Get workflow run details with events */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Workflow run detail */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowRunDetail'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflows/runs/{runId}/provider-events': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * List a run's provider events
     * @description Every event the run's providers streamed (text, thinking, tool calls with output, warnings, MCP status, compaction, subtasks, hooks, state), as the engine recorded them. Grouped by node; each node's in emission order. Rows written before the engine recorded envelopes come back translated, with a null attemptId.
     */
    get: {
      parameters: {
        query?: {
          /** @description Only this node (its persisted step name). */
          step?: string;
          /** @description Cursor attempt. Requires `step` and `afterSeq`. */
          attemptId?: string;
          /** @description Cursor seq: return the attempt's events after it and every later attempt's. Requires `step` and `attemptId`. */
          afterSeq?: number | null;
        };
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Provider events */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderEventsResponse'];
          };
        };
        /** @description Invalid cursor */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/workflows/runs/{runId}/graph': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Get the nodes and dependencies of the workflow a run ran
     * @description Read from the workflow source the run recorded, so a later change to the workflow does not change the answer. A run from before Archon recorded sources is answered from the current definition, as a resume continues it. The nodes of a loop group follow it, with its id as their loopGroup, and the loop group carries its round limit as maxIterations. The states of the nodes are in the run detail.
     */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WorkflowRunGraph'];
          };
        };
        /** @description Workflow run not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The workflow the run ran cannot be read: its recorded source is gone or changed, or the run is in no registered project */
        409: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/metrics': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Aggregate stored metric records by name, window and instrument */
    get: {
      parameters: {
        query?: {
          /** @description Window start: a duration before `until` (`40m`, `24h`, `7d`, `2w`) or an ISO date or time. Defaults to 30 days. */
          since?: string;
          /** @description Exclusive window end: an ISO date or time. Defaults to now. */
          until?: string;
          /** @description Only this metric name. */
          name?: string;
          /** @description Only records about this subject. */
          subject?: string;
          /** @description Only records from this codebase. */
          codebaseId?: string;
          /** @description An ISO date or time. Each group also reports records whose producing runs started before it against those started at or after it. */
          compare?: string;
          /** @description A node id. Each group also reports its records split by the model label that ran this node in their producing runs and the runs below them. Not combined with `compare` or `byDimension`; a node no producing run ran is a 400 listing the AI nodes they ran. */
          byModel?: string;
          /** @description A dimension key. Each group also reports its records split by the value they carry for this key in their `metric_dimensions` entry, each value's group with its own `compare` when `compare` is given. Not combined with `byModel`; a key no record in the window carries is a 400 listing the keys they carry. */
          byDimension?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['MetricsReport'];
          };
        };
        /** @description Malformed window, compare cut or byDimension key, byModel with compare or byDimension, a byModel node no producing run ran, or a byDimension key no record carries */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/metric-views': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** The overview cards workflow packs declare */
    get: {
      parameters: {
        query?: {
          /** @description Include this codebase's project packs. Without it, only bundled, home and installed packs. */
          codebaseId?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['MetricViews'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/observing': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** The last pass the installed wake watcher recorded */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Observing'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/forge/subjects': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * What the project's forge says of some issues and delivered changes
     * @description Each issue's title, state and URL (null, with a `reason`, for an issue the forge could not read), and for each change a run delivered: its URL, pull request number and whether it merged. A change its item recorded as merged (a land run, or `archon item merge-record`) is merged at the recorded time without asking the forge. Otherwise answers are cached on the server, in memory and in a file under its home so a restarted server keeps them (a change that has not merged for 60 s, an issue for 6 h and an issue the forge could not read for 10 min, a stale answer served while it refreshes); a change URL is looked up only in the repository the project's registered remote resolves to, and one elsewhere answers `unknown` with a `reason`, without the forge being asked about it; a first lookup slower than a few seconds answers `pending` (a change) or `pending: true` (an issue) for that read only, so read again shortly.
     */
    get: {
      parameters: {
        query: {
          /** @description The project whose forge to ask. */
          codebaseId: string;
          /** @description An issue number in the project remote; repeat once per issue. */
          issue?: string | string[];
          /** @description A run that delivered a change at a URL; repeat once per change, paired by position with `changeUrl`. */
          changeRun?: string | string[];
          /** @description The URL the `changeRun` at the same position delivered. */
          changeUrl?: string | string[];
          /** @description A run that delivered a change but named no URL: its item's run branches are searched for the pull request. */
          branchRun?: string | string[];
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ForgeSubjects'];
          };
        };
        /** @description Invalid query */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/packs/{pack}/graph': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** A pack's stages, outcomes and run-ended arrows, each active or declared */
    get: {
      parameters: {
        query: {
          /** @description The codebase whose project the pack is discovered from and its arrows launch in */
          codebaseId: string;
          /** @description An absolute directory the pack's workflows are discovered from instead of the codebase, as a binding's launch.discoveryCwd names it */
          workflowSource?: string;
        };
        header?: never;
        path: {
          /** @description The pack key: its folder name */
          pack: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['PackGraph'];
          };
        };
        /** @description workflowSource is not an absolute path */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Codebase not found, or no workflow of the pack was found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The store cannot hold run-ended bindings; the error names the trigger files */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/plugins': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** The installed plugins, and what an update would install */
    get: {
      parameters: {
        query?: {
          /** @description Also ask GitHub, or the folder a pack was installed from, what an update would install for each plugin */
          updates?: 'true' | 'false';
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['InstalledPlugins'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    /**
     * Add, update or remove a plugin, which runs its publisher's code on this machine
     * @description Does what `archon plugin` does, and asks for no confirmation: a client asks before it adds a plugin that is not official.
     */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['PluginChangeInput'];
        };
      };
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['PluginChangeResult'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change plugins */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The change was refused or failed; the error says why */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/plugins/marketplace': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** The plugins archon.diy lists, each judged for this Archon */
    get: {
      parameters: {
        query?: {
          /** @description Only plugins with every one of these words, as `archon plugin search` finds them */
          search?: string;
        };
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['PluginMarketplace'];
          };
        };
        /** @description The catalog on archon.diy could not be read */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/runs/{runId}/artifacts': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * List a run's artifact files
     * @description Walks the run's artifact directory and returns relative file paths with size + mtime. Drives the console Artifacts tab. Leaves out the engine's own `.archon` child at the root, the same rule `archon workflow get` applies; a workflow's own dotfiles are listed. Resolves for every project kind — `owner/repo`, `_local/<basename>`, and `_folder/<slug>` — preferring the run's persisted `output_root` and re-deriving from the codebase when it is absent or no longer inside ARCHON_HOME. A link is listed when it names a file inside the directory; one that points out, at a directory or at nothing is left out. What could not be read is named in `unreadable` and the rest is still listed, so a run wrote nothing only when both lists are empty. Returns 404 when the output location cannot be resolved at all.
     */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description OK */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ListArtifactsResponse'];
          };
        };
        /** @description Bad request */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/artifacts/{runId}/{filename}': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Read a workflow artifact file
     * @description Returns the file's exact bytes. The type is `text/markdown` for a `.md` file and `text/plain` for any other text, HTML and SVG included; a file that holds a NUL byte is binary and is `application/octet-stream`. A link that points out of the artifact directory is a 404.
     */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          runId: string;
          /** @description The complete relative filename encoded as one path value, including slash characters. */
          filename: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Artifact file contents */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'text/plain': string;
            'text/markdown': string;
            'application/octet-stream': string;
          };
        };
        /** @description Invalid artifact path or filename */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Run or artifact not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/config': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Get read-only configuration (safe subset) */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Configuration */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ConfigResponse'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/{id}/config': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * Get a project's merged configuration (safe subset)
     * @description Defaults, ~/.archon/config.yaml and the project's .archon/config.yaml, merged and with secrets removed. `envKeys` names the keys of the `env:` block; values are never returned. `baseBranch` is the base branch in effect for new worktrees and the setting that names it; absent when none is set.
     */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The project's merged configuration */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectConfigResponse'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The global or project config file is invalid */
        422: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/config/assistants': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    /** Update assistant configuration */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateAssistantConfigBody'];
        };
      };
      responses: {
        /** @description Updated configuration */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ConfigResponse'];
          };
        };
        /** @description Invalid request body, or the resulting config is invalid */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change the install's model settings */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/config/tiers': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    /**
     * Update model-tier presets (small/medium/large)
     * @description Writes the `tiers:` config to ~/.archon/config.yaml. Per-tier merge; a `null` tier value unsets it.
     */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateTiersBody'];
        };
      };
      responses: {
        /** @description Updated configuration */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ConfigResponse'];
          };
        };
        /** @description Invalid request body, or the resulting config is invalid */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change the install's model settings */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/config/aliases': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    /**
     * Update @custom model aliases
     * @description Writes the `aliases:` config to ~/.archon/config.yaml. Per-alias merge; a `null` alias value unsets it.
     */
    patch: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['UpdateAliasesBody'];
        };
      };
      responses: {
        /** @description Updated configuration */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ConfigResponse'];
          };
        };
        /** @description Invalid alias name, unknown provider, invalid effort, or the resulting config is invalid */
        400: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Web auth required (no signed-in user and no configured proxy identity header) */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Only the operator or an admin may change the install's model settings */
        403: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be looked up */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    trace?: never;
  };
  '/api/providers': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List registered AI providers */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description List of registered providers */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderListResponse'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/providers/{id}/models': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /**
     * List the models a provider connection offers
     * @description Asks the provider which models the selected scope's connection offers: `install` uses the provider's own login and the server env, `user` uses only the install's chosen stored credentials. It can start the provider process. The answer is kept for a few minutes and shared with run start; `fresh=true` asks the provider again. A lookup that fails answers `failed` with a reason, never an empty list. For a provider with reasoning control, each model carries `effortLevels`: the levels it may be saved with.
     */
    get: {
      parameters: {
        query: {
          scope: components['schemas']['ModelCatalogScope'];
          fresh?: 'true' | 'false';
        };
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The provider's answer for the scope; never a credential value */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProviderModelCatalog'];
          };
        };
        /** @description No registered provider has this id */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/providers/{id}/credential-check': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /**
     * Check an agent's own login on this machine
     * @description Runs the provider's native credential check (its CLI login, auth file or environment), which can start the provider process. GET /api/auth/providers never runs it, and reports an agent with no credential Archon can see as `not_checked`.
     */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The provider's answer; never a credential value */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CredentialStatus'];
          };
        };
        /** @description No registered provider has this id */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/{id}/environments': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** List isolation environments for a codebase */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description List of isolation environments */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['CodebaseEnvironmentsResponse'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/codebases/{id}/forge': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** A project's repository on its forge: facts, counts and the newest open items */
    get: {
      parameters: {
        query?: {
          /** @description 'true' reads the forge again instead of answering from a read of the last minute, and later requests get the new answer. */
          refresh?: 'true' | 'false';
        };
        header?: never;
        path: {
          id: string;
        };
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description The forge state. A project with no forge and a failed forge read are states of this resource, not errors. */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['ProjectForge'];
          };
        };
        /** @description Authentication required */
        401: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Codebase not found */
        404: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description Server error */
        500: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
        /** @description The caller could not be identified */
        503: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['Error'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/web-push/key': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Browser push public key */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description VAPID public key */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WebPushKey'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/web-push/subscriptions': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    get?: never;
    put?: never;
    /** Opt this browser into push */
    post: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['WebPushSubscription'];
        };
      };
      responses: {
        /** @description Subscribed */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WebPushSuccess'];
          };
        };
      };
    };
    /** Opt this browser out of push */
    delete: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody: {
        content: {
          'application/json': components['schemas']['WebPushDelete'];
        };
      };
      responses: {
        /** @description Unsubscribed */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['WebPushSuccess'];
          };
        };
      };
    };
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/health': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Health check */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Health status */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['HealthResponse'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
  '/api/update-check': {
    parameters: {
      query?: never;
      header?: never;
      path?: never;
      cookie?: never;
    };
    /** Check for available updates */
    get: {
      parameters: {
        query?: never;
        header?: never;
        path?: never;
        cookie?: never;
      };
      requestBody?: never;
      responses: {
        /** @description Update check result */
        200: {
          headers: {
            [name: string]: unknown;
          };
          content: {
            'application/json': components['schemas']['UpdateCheckResponse'];
          };
        };
      };
    };
    put?: never;
    post?: never;
    delete?: never;
    options?: never;
    head?: never;
    patch?: never;
    trace?: never;
  };
}
export interface components {
  schemas: {
    DagNodeSseEvent: {
      /** @enum {string} */
      type: 'dag_node';
      runId: string;
      nodeId: string;
      name: string;
      composed?: {
        nodeId: string;
        workflow: string;
        includes: string[];
      };
      /** @enum {string} */
      status: 'running' | 'completed' | 'failed' | 'skipped';
      duration?: number;
      error?: string;
      reason?: components['schemas']['NodeSkipReason'];
      cause?: components['schemas']['SkipCause'];
      execution?: {
        runId: string;
        path: string;
        node:
          | {
              id: string;
              /** @enum {string} */
              kind: 'agent';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
              source:
                | {
                    /** @enum {string} */
                    kind: 'inline';
                  }
                | {
                    /** @enum {string} */
                    kind: 'command';
                    name: string;
                  };
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'exec';
              /** @enum {string} */
              runtime: 'sh' | 'bun' | 'uv';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'loop';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
              command?: string;
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'loop_group';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'gate';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'halt';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'wait';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'workflow';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
              /** @enum {boolean} */
              fanOut?: true;
            }
          | {
              id: string;
              /** @enum {string} */
              kind: 'compose_fan_out';
              composed?: {
                nodeId: string;
                workflow: string;
                includes: string[];
              };
            }
          | {
              /** @enum {string} */
              kind: 'compose_fan_out_instance';
              id: string;
            };
        invocation: {
          id: string;
          /** Format: date-time */
          startedAt: string;
          loopPath: {
            groupId: string;
            iteration: number;
          }[];
          fanOutPath?: {
            scope: string;
            identity: string;
          }[];
          checkoutStart?:
            | {
                /** @enum {string} */
                kind: 'git';
                /** Format: date-time */
                sampledAt: string;
                commit: string | null;
                tree: string | null;
                worktree:
                  | {
                      /** @enum {string} */
                      status: 'clean';
                    }
                  | {
                      /** @enum {string} */
                      status: 'dirty';
                      /** @enum {string} */
                      content: 'complete' | 'incomplete';
                      staged: number;
                      unstaged: number;
                      untracked: number;
                      manifest: {
                        pointer: {
                          /** @enum {string} */
                          type: 'archon_artifact';
                          run_id: string;
                          path: string;
                        };
                        sha256: string;
                        entries: number;
                      };
                    };
                cutFromCommit?: string;
              }
            | {
                /** @enum {string} */
                kind: 'not_git';
                /** Format: date-time */
                sampledAt: string;
              }
            | {
                /** @enum {string} */
                kind: 'unavailable';
                /** Format: date-time */
                sampledAt: string;
                /** @enum {string} */
                reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
              };
        };
        attempt: {
          id: string;
          /** Format: date-time */
          startedAt: string;
          checkoutStart?:
            | {
                /** @enum {string} */
                kind: 'git';
                /** Format: date-time */
                sampledAt: string;
                commit: string | null;
                tree: string | null;
                worktree:
                  | {
                      /** @enum {string} */
                      status: 'clean';
                    }
                  | {
                      /** @enum {string} */
                      status: 'dirty';
                      /** @enum {string} */
                      content: 'complete' | 'incomplete';
                      staged: number;
                      unstaged: number;
                      untracked: number;
                      manifest: {
                        pointer: {
                          /** @enum {string} */
                          type: 'archon_artifact';
                          run_id: string;
                          path: string;
                        };
                        sha256: string;
                        entries: number;
                      };
                    };
                cutFromCommit?: string;
              }
            | {
                /** @enum {string} */
                kind: 'not_git';
                /** Format: date-time */
                sampledAt: string;
              }
            | {
                /** @enum {string} */
                kind: 'unavailable';
                /** Format: date-time */
                sampledAt: string;
                /** @enum {string} */
                reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
              };
        };
        binding: {
          provider?: string;
          credential?:
            | {
                vendor: string;
                /** @enum {string} */
                source: 'archon';
                name: string;
              }
            | {
                vendor: string;
                /** @enum {string} */
                source: 'native';
              };
          model?: {
            requested?: string;
            resolved:
              | {
                  /** @enum {string} */
                  source: 'provider';
                  value: string;
                }
              | {
                  /** @enum {string} */
                  source: 'unavailable';
                  /** @enum {string} */
                  reason:
                    | 'unsupported'
                    | 'not_reported'
                    | 'unknown'
                    | 'not_applicable'
                    | 'invalid'
                    | 'incomplete';
                };
          };
          /** @enum {string} */
          tier?: 'small' | 'medium' | 'large';
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
          sessionPreview?: string;
          /** @enum {string} */
          sessionOrigin?: 'fresh' | 'resumed' | 'resume-failed-cold';
        };
        timing: {
          /** Format: date-time */
          startedAt: string;
          durationMs?: number;
        };
        spend: {
          tokens:
            | {
                /** @enum {string} */
                source: 'provider';
                value: {
                  input: number;
                  output: number;
                  cacheRead?: number;
                  cacheWrite?: number;
                  /** @enum {boolean} */
                  cachePartial?: true;
                  total?: number;
                  cost?: number;
                  calls?: {
                    responseId?: string;
                    provider?: string;
                    model?: string;
                    input: number;
                    output: number;
                    cacheRead?: number;
                    cacheWrite?: number;
                  }[];
                  /** @enum {boolean} */
                  callsPartial?: true;
                };
              }
            | {
                /** @enum {string} */
                source: 'unavailable';
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete';
              };
          costUsd:
            | {
                /** @enum {string} */
                source: 'provider';
                value: number;
                /** @enum {boolean} */
                partial?: true;
              }
            | {
                /** @enum {string} */
                source: 'unavailable';
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete';
              };
          stopReason:
            | {
                /** @enum {string} */
                source: 'provider';
                value: string;
              }
            | {
                /** @enum {string} */
                source: 'unavailable';
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete';
              };
          numTurns:
            | {
                /** @enum {string} */
                source: 'provider';
                value: number;
              }
            | {
                /** @enum {string} */
                source: 'unavailable';
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete';
              };
        };
        /** @enum {string} */
        accounting: 'node' | 'aggregate' | 'instance' | 'amendment';
        lifecycle:
          | {
              /** @enum {string} */
              status: 'started';
            }
          | {
              /** @enum {string} */
              status: 'completed';
            }
          | {
              /** @enum {string} */
              status: 'failed';
              error: string;
              /** @enum {boolean} */
              retryable?: false;
              /** @enum {string} */
              failureKind?:
                | 'fatal'
                | 'transient'
                | 'unknown'
                | 'rate_limited'
                | 'overloaded'
                | 'timeout'
                | 'exec_failed'
                | 'output_contract'
                | 'schema_unmet'
                | 'max_iterations'
                | 'child_failed'
                | 'cancelled'
                | 'config'
                | 'outcome_unknown';
              providerFailure?: {
                /** @enum {string} */
                class:
                  | 'auth'
                  | 'quota_exhausted'
                  | 'budget_exceeded'
                  | 'misconfigured'
                  | 'rate_limited'
                  | 'overloaded'
                  | 'transient'
                  | 'schema_unmet'
                  | 'unknown';
                retryAfterMs?: number;
                /** Format: date-time */
                resetAt?: string;
                evidence: string;
              };
              failureProvider?: string;
              failureCredential?:
                | {
                    vendor: string;
                    /** @enum {string} */
                    source: 'archon';
                    name: string;
                  }
                | {
                    vendor: string;
                    /** @enum {string} */
                    source: 'native';
                  };
              exitCode?: number;
            }
          | {
              /** @enum {string} */
              status: 'skipped';
              /** @enum {string} */
              reason:
                | 'prior_success'
                | 'when_condition'
                | 'when_condition_parse_error'
                | 'trigger_rule'
                | 'timeout';
              cause:
                | {
                    /** @enum {string} */
                    kind: 'condition';
                    expr: string;
                    boundary?: {
                      includeId: string;
                      workflow: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'condition_parse_error';
                    expr: string;
                    boundary?: {
                      includeId: string;
                      workflow: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'timeout';
                    boundary?: {
                      includeId: string;
                      workflow: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'upstream_failed';
                    origin: string;
                    boundary?: {
                      includeId: string;
                      workflow: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'upstream_skipped';
                    origin: string;
                    boundary?: {
                      includeId: string;
                      workflow: string;
                    };
                  };
            }
          | {
              /** @enum {string} */
              status: 'suspended';
              point:
                | 'approval'
                | 'interactive_loop'
                | 'writeback'
                | 'child_workflow'
                | 'fan_out'
                | 'iteration'
                | 'wait';
              itemsLeft?: number[];
            };
      };
      timestamp: number;
    };
    /** @enum {string} */
    NodeSkipReason:
      | 'prior_success'
      | 'when_condition'
      | 'when_condition_parse_error'
      | 'trigger_rule'
      | 'timeout';
    SkipCause:
      | {
          /** @enum {string} */
          kind: 'condition';
          expr: string;
          boundary?: {
            includeId: string;
            workflow: string;
          };
        }
      | {
          /** @enum {string} */
          kind: 'condition_parse_error';
          expr: string;
          boundary?: {
            includeId: string;
            workflow: string;
          };
        }
      | {
          /** @enum {string} */
          kind: 'timeout';
          boundary?: {
            includeId: string;
            workflow: string;
          };
        }
      | {
          /** @enum {string} */
          kind: 'upstream_failed';
          origin: string;
          boundary?: {
            includeId: string;
            workflow: string;
          };
        }
      | {
          /** @enum {string} */
          kind: 'upstream_skipped';
          origin: string;
          boundary?: {
            includeId: string;
            workflow: string;
          };
        };
    /** @description One iteration of a loop started, completed or failed; the loop node goes on. */
    WorkflowStepSseEvent: {
      /** @enum {string} */
      type: 'workflow_step';
      runId: string;
      /** @description The loop node, by the id this stream's `dag_node` messages give it. */
      nodeId: string;
      /** @description `iteration` minus 1. */
      step: number;
      /** @description The loop's iteration limit on `running`; 0, for not given, on the others. */
      total: number;
      name: string;
      /** @enum {string} */
      status: 'running' | 'completed' | 'failed';
      duration?: number;
      /** @description Counts from 1. */
      iteration: number;
      error?: string;
      timestamp: number;
    };
    MessagesStoredSseEvent: {
      /** @enum {string} */
      type: 'messages_stored';
      timestamp: number;
    };
    MessageAttachments: {
      files: {
        name: string;
        mimeType: string;
        size: number;
      }[];
    };
    /** @enum {string} */
    WorkflowEventType:
      | 'run_attention_changed'
      | 'attention_notice_sent'
      | 'workflow_started'
      | 'workflow_completed'
      | 'workflow_failed'
      | 'workflow_cancelled'
      | 'workflow_resumed'
      | 'workflow_unpaused'
      | 'workflow.run_adopted'
      | 'workflow.checkout_shared'
      | 'node_started'
      | 'node_suspended'
      | 'node_completed'
      | 'node_failed'
      | 'node_skipped'
      | 'node_skipped_prior_success'
      | 'node_prior_cache_invalidated'
      | 'node_always_run_reset'
      | 'node_retry_scheduled'
      | 'worktree_setup_started'
      | 'worktree_setup_completed'
      | 'worktree_setup_failed'
      | 'node_deferred_usage'
      | 'run_budget_work_unit'
      | 'provider_slot_wait'
      | 'script_tool_call'
      | 'loop_iteration_started'
      | 'loop_iteration_completed'
      | 'loop_iteration_failed'
      | 'provider_event'
      | 'ralph_story_started'
      | 'ralph_story_completed'
      | 'approval_requested'
      | 'approval_received'
      | 'pause_notice_undelivered'
      | 'wait_started'
      | 'wait_continued'
      | 'wait_signaled'
      | 'wait_answered'
      | 'attention_labeled'
      | 'ask_answered'
      | 'ask_withdrawn'
      | 'asks_settled'
      | 'wait_completed'
      | 'wait_expired'
      | 'quota_resume_scheduled'
      | 'quota_resume_triggered'
      | 'quota_resume_exhausted'
      | 'quota_resume_skipped'
      | 'source_released'
      | 'operator_paused'
      | 'workflow_artifact'
      | 'integration_operation'
      | 'item_merge_observed'
      | 'node_session_resumed'
      | 'node_session_not_continued'
      | 'container_created'
      | 'container_stopped'
      | 'container_resumed'
      | 'container_destroyed'
      | 'writeback_requested'
      | 'writeback_applied'
      | 'writeback_discarded'
      | 'evidence_validation_failed'
      | 'run_budget_refused'
      | 'workflow_parse_warnings'
      | 'credential_check_inconclusive'
      | 'model_effort_check_inconclusive'
      | 'run_credential_sources'
      | 'workflow_cleanup_warning'
      | 'workflow_deprecation_notice'
      | 'workflow_notice'
      | 'stall_message'
      | 'fan_out_instances';
    WebPushPayload:
      | {
          runId: string;
          workflowName: string;
          /** @enum {string} */
          kind: 'attention' | 'terminal';
        }
      | {
          runId: string;
          workflowName: string;
          /** @enum {string} */
          kind: 'stalled';
          nodeId: string;
          tools: string[];
        };
    RunAttention:
      | {
          /** @enum {string} */
          kind: 'stalled_tool_calls';
          runId: string;
          /** @enum {string} */
          status: 'running';
          calls: {
            streamId: string;
            nodeId: string;
            provider: string;
            toolCallId: string;
            name: string;
            title?: string;
            /** Format: date-time */
            startedAt: string;
            /** Format: date-time */
            lastProgressAt: string;
            /** Format: date-time */
            raisedAt: string;
            thresholdMs: number;
            elapsedMs: number;
            stalledForMs: number;
          }[];
        }
      | {
          /** @enum {string} */
          kind: 'attention';
          runId: string;
          nodeId: string;
          message: string;
          occurrence: string;
          ref: string;
          /** @enum {string} */
          form: 'message' | 'approval' | 'select' | 'multi_select';
          options: {
            id: string;
            label?: string;
            does?: string;
            value?: unknown;
          }[];
          /** @enum {boolean} */
          other?: true;
          recommendation?: {
            option: string;
            why: string;
            /** @enum {string} */
            confidence?: 'low' | 'medium' | 'high';
          };
          artifacts?: {
            /** @enum {string} */
            type: 'archon_artifact';
            run_id: string;
            path: string;
            /** @enum {string} */
            unavailable?: 'missing' | 'empty' | 'unreadable';
          }[];
          /** Format: date-time */
          deadline?: string;
        }
      | {
          /** @enum {string} */
          kind: 'usage_limit';
          runId: string;
          nodeId: string;
          /** Format: date-time */
          resumeAt: string;
        }
      | {
          /** @enum {string} */
          kind: 'blocked_on_children';
          runId: string;
          nodeId: string;
          childRunIds: string[];
        }
      | {
          /** @enum {string} */
          kind: 'unreadable';
          runId: string;
          /** @enum {string} */
          reason:
            | 'malformed_tool_call_attention'
            | 'paused_without_wait'
            | 'removed_approval_gate'
            | 'wait_without_pause_id'
            | 'child_run_missing'
            | 'child_chain_too_deep'
            | 'source_release_not_continued'
            | 'continuation_given_up'
            | 'requirement_unmet'
            | 'checkout_unlinked'
            | 'ai_not_ready'
            | 'checkout_missing'
            | 'source_home_unknown';
          detail: string;
        }
      | {
          /** @enum {string} */
          kind: 'terminal';
          runId: string;
          /** @enum {string} */
          status: 'completed' | 'failed' | 'cancelled';
          /** Format: date-time */
          at: string | null;
        };
    StartCause:
      | {
          /** @enum {string} */
          kind: 'run_ended';
          runId: string;
          sourceInstanceId: string;
        }
      | {
          /** @enum {string} */
          kind: 'run_failed';
          runId: string;
          sourceInstanceId: string;
        }
      | {
          /** @enum {string} */
          kind: 'asks_settled';
          runId: string;
        }
      | {
          /** @enum {string} */
          kind: 'run_fired';
          runId: string;
          node: string | null;
        }
      | {
          /** @enum {string} */
          kind: 'restart';
          runId: string;
        }
      | {
          /** @enum {string} */
          kind: 'operator_start';
        }
      | {
          /** @enum {string} */
          kind: 'timer';
          receiptId: string;
          sourceInstanceId: string;
        }
      | {
          /** @enum {string} */
          kind: 'receipt';
          receiptId: string;
          sourceInstanceId: string;
        };
    AuthStatusResponse: {
      enabled: boolean;
      /** @enum {string} */
      signup: 'allowlist' | 'open' | 'disabled';
    };
    GithubDeviceStartResponse: {
      device_code: string;
      user_code: string;
      verification_uri: string;
      interval: number;
      expires_in: number;
    };
    Error: {
      error: string;
      detail?: string;
    };
    GithubDevicePollResponse: {
      /** @enum {string} */
      status: 'pending' | 'connected' | 'expired' | 'denied' | 'error';
      githubLogin?: string;
      detail?: string;
    };
    GithubDevicePollBody: {
      device_code: string;
    };
    GithubConnectionStatus: {
      connected: boolean;
      githubLogin: string | null;
    };
    GithubDisconnectResponse: {
      success: boolean;
    };
    ProviderKeyListResponse: {
      available: string[];
      subscriptionAvailable: string[];
      agents: components['schemas']['AgentCredentials'][];
    };
    AgentCredentials:
      | {
          id: string;
          displayName: string;
          /** @enum {string} */
          catalog: 'static';
          /** @enum {string} */
          readiness: 'ready' | 'not_checked';
          credentials: components['schemas']['AgentCredentialStatus'][];
        }
      | {
          id: string;
          displayName: string;
          /** @enum {string} */
          catalog: 'dynamic';
          credentials: components['schemas']['AgentCredentialStatus'][];
        };
    AgentCredentialStatus: {
      vendor: string;
      displayName: string;
      kinds: ('api_key' | 'subscription' | 'ambient')[];
      /** @enum {string|null} */
      connected: 'api_key' | 'oauth' | null;
      connectionConsumed: boolean;
      subscriptionAvailable: boolean;
      installEnv: boolean;
      ambientConfigured?: boolean;
      usable: boolean;
    };
    ProviderKeySetResponse: {
      success: boolean;
      vendor: string;
      name: string;
      /** @enum {string} */
      kind: 'api_key' | 'oauth';
    };
    ProviderKeySetBody: {
      apiKey: string;
    };
    ProviderKeyDeleteResponse: {
      success: boolean;
    };
    ProviderOAuthStartResponse: {
      sessionId: string;
      /** @enum {string} */
      mode: 'manual' | 'device';
      url?: string;
      userCode?: string;
      verificationUri?: string;
      expiresIn: number;
    };
    ProviderOAuthStartBody: {
      name: string;
    };
    ProviderOAuthPollResponse: {
      /** @enum {string} */
      status: 'pending' | 'connected' | 'error';
      detail?: string;
      /** @enum {string} */
      mode?: 'manual' | 'device';
      url?: string;
      userCode?: string;
      verificationUri?: string;
    };
    ProviderOAuthPollBody: {
      sessionId: string;
      code?: string;
    };
    UserAiPrefsWithProblems: {
      tiers?: components['schemas']['UserTiersConfig'];
      aliases?: {
        [key: string]: components['schemas']['TierEntry'];
      };
      defaultProvider?: string;
      defaultModel?: string;
      problems?: components['schemas']['UserAiPrefProblem'][];
    };
    UserTiersConfig: {
      small?: components['schemas']['TierEntry'];
      medium?: components['schemas']['TierEntry'];
      large?: components['schemas']['TierEntry'];
    };
    TierEntry: {
      provider: string;
      model: string;
      /** @enum {string} */
      effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
    };
    UserAiPrefProblem: {
      /** @enum {string} */
      part: 'tiers' | 'aliases' | 'default';
      name?: string;
      problem: string;
    };
    UpdatedUserAiPrefs: {
      tiers?: components['schemas']['UserTiersConfig'];
      aliases?: {
        [key: string]: components['schemas']['TierEntry'];
      };
      defaultProvider?: string;
      defaultModel?: string;
      dropped?:
        | {
            /** @enum {string} */
            kind: 'entries';
            names: string[];
          }
        | {
            /** @enum {string} */
            kind: 'all';
          };
    };
    UpdateUserTiersBody: {
      tiers: {
        small?: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
        medium?: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
        large?: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
      };
    };
    UpdateUserAliasesBody: {
      aliases: {
        [key: string]: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
      };
    };
    UserAiPrefs: {
      tiers?: components['schemas']['UserTiersConfig'];
      aliases?: {
        [key: string]: components['schemas']['TierEntry'];
      };
      defaultProvider?: string;
      defaultModel?: string;
    };
    UpdateUserDefaultBody: {
      provider: string | null;
      model?: string | null;
    };
    ConversationListResponse: components['schemas']['Conversation'][];
    Conversation: {
      id: string;
      platform_type: string;
      platform_conversation_id: string;
      codebase_id: string | null;
      cwd: string | null;
      isolation_env_id: string | null;
      ai_assistant_type: string;
      title: string | null;
      hidden: boolean;
      /** Format: date-time */
      deleted_at: string | null;
      /** Format: date-time */
      last_activity_at: string | null;
      user_id: string | null;
      /** Format: date-time */
      created_at: string;
      /** Format: date-time */
      updated_at: string;
    };
    CreateConversationResponse: {
      conversationId: string;
      id: string;
      dispatched?: boolean;
      turnId?: string;
    };
    CreateConversationBody: {
      codebaseId?: string;
      message?: string;
    };
    SuccessResponse: {
      success: boolean;
    };
    UpdateConversationBody: {
      title?: string;
    };
    MessageListResponse: components['schemas']['Message'][];
    Message: {
      id: string;
      conversation_id: string;
      /** @enum {string} */
      role: 'user' | 'assistant';
      content: string;
      metadata: string;
      user_id: string | null;
      /** Format: date-time */
      created_at: string;
    };
    DispatchResponse: {
      accepted: boolean;
      status: string;
      turnId: string;
    };
    SendMessageBody: {
      message: string;
    };
    SendMessageMultipartBody: {
      message: string;
      /** @description Repeated files parts, each at most 10485760 bytes. Upload MIME type restrictions apply. */
      files?: string[];
    };
    CancelConversationResponse: {
      cancelled: boolean;
    };
    CancelConversationBody: {
      turnId: string;
    };
    CodebaseListResponse: (components['schemas']['Codebase'] & {
      /** @description The keys of the workflow packs with a run on an item of this project, as GET /api/packs/{pack}/graph takes them. Empty when the project has no item on a pack stage; null when the item runs could not be scanned. */
      item_packs: string[] | null;
      /** @description The project that stands for the remote of this one, by ID and name: the oldest that shares it. Absent when this project stands for its own remote, has none, or remotes could not be compared. A client that wants one row for each remote leaves out the rows that have it. */
      duplicate_of?: {
        id: string;
        name: string;
      };
      /** @description What is wrong with the checkout of this project, with the operation that repairs it. Absent when the checkout can be used. */
      problem?: {
        /** @enum {string} */
        kind: 'relative_path' | 'missing_checkout' | 'unreadable_checkout';
        message: string;
      };
    })[];
    Codebase: {
      id: string;
      name: string;
      repository_url: string | null;
      default_cwd: string;
      default_branch: string | null;
      ai_assistant_type: string | null;
      /** @enum {string} */
      kind: 'repo' | 'folder';
      /** Format: date-time */
      created_at: string;
      /** Format: date-time */
      updated_at: string;
    };
    InspectBaseBranchResponse:
      | {
          /** @enum {string} */
          kind: 'registered';
        }
      | {
          /** @enum {string} */
          kind: 'folder';
        }
      | {
          /** @enum {string} */
          kind: 'repo';
          defaultBranch: string | null;
          /** @enum {string|null} */
          reason: 'no_remote' | 'ambiguous_remote' | 'remote_unavailable' | 'unknown_head' | null;
        };
    InspectBaseBranchBody:
      | {
          url: string;
        }
      | {
          path: string;
        };
    CodebaseEnvVarsResponse: {
      keys: string[];
    };
    EnvVarMutationResponse: {
      success: boolean;
    };
    SetEnvVarBody: {
      key: string;
      value: string;
    };
    WorkflowListResponse: {
      workflows: components['schemas']['WorkflowListEntry'][];
      recommended: string[];
      errors?: components['schemas']['WorkflowLoadError'][];
    };
    WorkflowListEntry: {
      workflow: components['schemas']['WorkflowListDefinition'];
      source: components['schemas']['WorkflowSource'];
      includeOnly: boolean;
      parseWarnings?: string[];
    };
    WorkflowListDefinition: {
      name: string;
      description: string;
      provider?: string;
      model?: string | string[];
      /** @enum {string} */
      webSearchMode?: 'disabled' | 'cached' | 'live';
      /** @enum {string} */
      effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
      fallbackModel?: string;
      betas?: string[];
      sandbox?: {
        enabled?: boolean;
        autoAllowBashIfSandboxed?: boolean;
        allowUnsandboxedCommands?: boolean;
        network?: {
          allowedDomains?: string[];
          allowManagedDomainsOnly?: boolean;
          allowUnixSockets?: string[];
          allowAllUnixSockets?: boolean;
          allowLocalBinding?: boolean;
          httpProxyPort?: number;
          socksProxyPort?: number;
        } & {
          [key: string]: unknown;
        };
        filesystem?: {
          allowWrite?: string[];
          denyWrite?: string[];
          denyRead?: string[];
        } & {
          [key: string]: unknown;
        };
        ignoreViolations?: {
          [key: string]: string[];
        };
        enableWeakerNestedSandbox?: boolean;
        enableWeakerNetworkIsolation?: boolean;
        excludedCommands?: string[];
        ripgrep?: {
          command: string;
          args?: string[];
        } & {
          [key: string]: unknown;
        };
      } & {
        [key: string]: unknown;
      };
      worktree?: {
        enabled?: boolean;
      };
      container?: {
        enabled?: boolean;
        /** @enum {string} */
        write_back?: 'approve' | 'auto';
      };
      budget?: {
        max_work_units?: number;
        max_spend_usd?: number;
      };
      mutates_checkout?: boolean;
      resource?: {
        name: string;
        capacity?: number;
      };
      persist_sessions?: boolean;
      tags?: string[];
      requires?: 'github'[];
      inputs?: {
        [key: string]: {
          session?: boolean;
          required?: boolean;
          default?: unknown;
          description?: string;
          /** @enum {string} */
          from?: 'message';
          result_of?: string;
          /** @enum {string} */
          at?: 'checkout';
          history_of?: string;
          reset_on?: string;
        };
      };
      returns?: string;
      observes?: boolean;
      deprecated?: {
        message: string;
      };
      display?: {
        label: string;
        short?: string;
        blurb?: string;
        story?:
          | string
          | {
              withChange: string;
              withoutChange: string;
            };
        outcomes?: {
          [key: string]: {
            label?: string;
            story?:
              | string
              | {
                  withChange: string;
                  withoutChange: string;
                };
          };
        };
        phases?: {
          label: string;
          cards: {
            title: string;
            text: string;
            icon: string;
            kind: string;
            covers: string[];
          }[];
        }[];
        marks?: {
          node: string;
          outcome: string;
          means: string;
        }[];
        results?: {
          [key: string]: string;
        };
        replaces?: {
          workflow: string;
          loops?: {
            [key: string]: string;
          };
          marks?: {
            node: string;
            outcome: string;
            means: string;
          }[];
          results?: {
            [key: string]: string;
          };
        }[];
      };
      nodes: components['schemas']['WorkflowListNode'][];
      result?: {
        outcome?: string;
        asks?: string;
        options?: {
          /** @description The option's id: kebab-case, one token (e.g. 'keep-the-flag'). The answer names it. */
          id: string;
          /** @description What choosing this option does: the change or action that follows from it. */
          does: string;
          /** @description What this option costs: what is given up, what breaks, what has to follow. */
          cost: string;
          label?: string;
        }[];
        names?: true | string[];
        other?: boolean;
        waits?: string;
        ends?: string[];
        stops?: string[];
        summary?: string;
      };
    };
    WorkflowListNode: {
      id: string;
      kind: components['schemas']['WorkflowNodeKind'];
      depends_on?: string[];
      loop_group?: {
        nodes: components['schemas']['WorkflowListNode'][];
      } & {
        [key: string]: unknown;
      };
    } & {
      [key: string]: unknown;
    };
    /** @enum {string} */
    WorkflowNodeKind:
      | 'command'
      | 'prompt'
      | 'bash'
      | 'script'
      | 'loop'
      | 'loop_group'
      | 'approval'
      | 'wait'
      | 'workflow'
      | 'cancel'
      | 'compose_fan_out';
    /** @enum {string} */
    WorkflowSource: 'project' | 'bundled' | 'global' | 'installed';
    WorkflowLoadError: {
      filename: string;
      workflowName?: string;
      error: string;
      /** @enum {string} */
      errorType: 'read_error' | 'parse_error' | 'validation_error';
    };
    WorkflowBadRequest: components['schemas']['Error'] & {
      /**
       * @description Why the cwd was refused: missing, or in no registered project
       * @enum {string}
       */
      code?: 'CWD_REQUIRED' | 'INVALID_CWD';
    };
    RunsNeedingAttentionResponse: {
      runs: components['schemas']['DashboardWorkflowRun'][];
      items: components['schemas']['AttentionQueueItem'][];
      answerRefusals: {
        [key: string]: string;
      };
      lines: {
        [key: string]: string[];
      };
      degraded?: {
        /** @enum {string} */
        type: 'degraded';
        /** @enum {string} */
        reason: 'run_unreadable';
        runId?: string;
      }[];
    };
    DashboardWorkflowRun: {
      origin: {
        conversationId?: string;
        parentConversationId?: string;
        userId?: string;
      } | null;
      id: string;
      workflow_name: string;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      codebase_id: string | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      /** @enum {string|null} */
      outcome: 'succeeded' | 'failed' | null;
      completed_outcome: string | null;
      user_message: string;
      metadata: components['schemas']['WorkflowRunMetadata'];
      started_at: string;
      active_phase_started_at: string | null;
      completed_at: string | null;
      last_activity_at: string | null;
      working_path: string | null;
      user_id: string | null;
      parent_run_id: string | null;
      adopted_from_run_id: string | null;
      output_root: string | null;
      checkout_baseline:
        | {
            /** @enum {string} */
            kind: 'git';
            /** Format: date-time */
            sampledAt: string;
            commit: string | null;
            tree: string | null;
            worktree:
              | {
                  /** @enum {string} */
                  status: 'clean';
                }
              | {
                  /** @enum {string} */
                  status: 'dirty';
                  /** @enum {string} */
                  content: 'complete' | 'incomplete';
                  staged: number;
                  unstaged: number;
                  untracked: number;
                  manifest: {
                    pointer: {
                      /** @enum {string} */
                      type: 'archon_artifact';
                      run_id: string;
                      path: string;
                    };
                    sha256: string;
                    entries: number;
                  };
                };
            cutFromCommit?: string;
          }
        | {
            /** @enum {string} */
            kind: 'not_git';
            /** Format: date-time */
            sampledAt: string;
          }
        | {
            /** @enum {string} */
            kind: 'unavailable';
            /** Format: date-time */
            sampledAt: string;
            /** @enum {string} */
            reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
          }
        | null;
      item_id: string | null;
      /** Format: date-time */
      files_retired_at: string | null;
      /** Format: date-time */
      owner_seen_at?: string | null;
      codebase_name: string | null;
      item_key: string | null;
      item_title: string | null;
      platform_type: string | null;
      worker_platform_id: string | null;
      parent_platform_id: string | null;
      active_nodes: string[];
      queued_nodes: {
        node_id: string;
        provider: string;
      }[];
      /** @description The inputs the run was invoked with (`--input`, `runStart`'s `inputs`, a parent's `with:`), as text by name: not the pack settings and declared defaults `metadata.inputs` also holds. What re-running the run supplies again; an input declared `from: message` holds the run's message, so send that input or the message, not both. Empty for a run started before runs recorded it. */
      supplied_inputs: {
        [key: string]: string;
      };
      attention: components['schemas']['RunAttention'] | null;
      /** @description An operator's pause (`archon workflow pause`): `requested` while the run still runs the nodes, loop rounds and list items it had started and pauses once they finish, `paused` once it stopped, with who asked, through which surface and when. Null when the run is in neither. Derived from the run row; a resume ends it. */
      operator_pause: {
        /** @enum {string} */
        state: 'requested' | 'paused';
        requested: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        /** Format: date-time */
        pausedAt: string | null;
        /** @description Who asked and through which surface, in the words every Archon surface uses; the surface alone when nobody is named. For display: `requested` holds the fields. */
        who: string;
      } | null;
      /** @description Set while the run is stopping: it was asked to stop (`runCancel`, or `runAbandon` of a run above it) and its executor has not recorded it cancelled yet, with when and who asked. A stopping run may read running or paused; it asks nothing and takes no answer. Null otherwise. Derived from the run row; a resume ends it. */
      stop_request: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      } | null;
      /** @description The ref of the event wait the run is paused at: what `POST /api/wait/signal` and `archon workflow signal --ref` take. Null when the run is not paused at an event wait. Derived from the run row. */
      event_wait_ref: string | null;
      /**
       * @description Why the run cannot be resumed. Every read says what the run's record alone refuses: `files_retired` (retention retired its files), `source_unavailable` (it failed because its workflow source could not be used) or `no_checkout` (it has no checkout, as a run that failed before its checkout was prepared). `GET /api/workflows/runs/{runId}` gives a failed run the answer of `failed.resumeRefusal` on its attention item, which also covers a checkout that is gone and a resume that would only fail again; a list does not read that. Null when nothing read refuses one; a resume still checks the run's status, owner, waits and source.
       * @enum {string|null}
       */
      resume_refusal:
        | 'files_retired'
        | 'source_unavailable'
        | 'no_checkout'
        | 'checkout_released'
        | 'checkout_missing'
        | 'other_home'
        | 'source_home_unknown'
        | 'budget_refused'
        | 'max_iterations'
        | 'child_limit'
        | 'child_cancelled'
        | null;
      /** @description The outcome to show for the run: `succeeded` or `failed` for the boolean form, or a named outcome. A run completed by an Archon from before `completed_outcome` shows its `outcome`. Null for a run that did not complete or declared no outcome. Derived from the run row. */
      displayed_outcome: string | null;
      /**
       * @description What this server observes about the run's execution owner while its state needs one (running, paused after it was asked to stop, or paused on a sub-run that runs in its process), by the rule `archon workflow wait` uses for `owner_lost`: `reachable` (an owner answers), `unreachable` (the recorded owner is on this server's host and user and nothing answers; the stored status is unchanged and abandoning the run is the operator's call), `unknown` (this server cannot observe the owner: another host or user, no recorded owner, or no answer in time). Null when the run needs no owner now (an ordinary pause, a pending or ended run). Observed per request; never stored.
       * @enum {string|null}
       */
      owner_observation: 'reachable' | 'unreachable' | 'unknown' | null;
      progress: components['schemas']['RunProgress'];
    };
    WorkflowRunMetadata: {
      /** @description The run's resolved inputs, as canonical text by name. A list response omits them; the run detail returns them. */
      inputs?: {
        [key: string]: string;
      };
      /** @description The run's logical input values, when any is non-string. A list response omits them; the run detail returns them. */
      inputs_values?: {
        [key: string]: unknown;
      };
      tool_call_attention?: {
        streamId: string;
        nodeId: string;
        provider: string;
        toolCallId: string;
        name: string;
        title?: string;
        /** Format: date-time */
        startedAt: string;
        /** Format: date-time */
        lastProgressAt: string;
        /** Format: date-time */
        raisedAt: string;
        thresholdMs: number;
      }[];
      wait?: components['schemas']['WorkflowWaitContext'];
      stop_reason?: components['schemas']['RunStopReason'];
      /** @description The stored record of a cancel, which an ended run may keep. Read `stop_request` to know whether the run is stopping. */
      stop_requested?: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      };
      cancelled_by_node?: components['schemas']['CancelledByNodeMetadata'];
      start_wait?: components['schemas']['StartWait'];
      total_cost_usd?: number;
    } & {
      [key: string]: unknown;
    };
    WorkflowWaitContext:
      | {
          /** @enum {string} */
          owner: 'node';
          nodeId: string;
          pauseId?: string;
          /** @enum {string} */
          kind: 'time';
          /** Format: date-time */
          waitingSince: string;
          /** Format: date-time */
          resumeAt: string;
        }
      | {
          /** @enum {string} */
          owner: 'node';
          nodeId: string;
          pauseId?: string;
          /** @enum {string} */
          kind: 'event';
          /** Format: date-time */
          waitingSince: string;
          /** Format: date-time */
          resumeAt: string;
          event: string;
          /** Format: date-time */
          signaledAt?: string;
          payload?: unknown;
        }
      | {
          /** @enum {string} */
          owner: 'node';
          nodeId: string;
          /** @enum {string} */
          kind: 'attention';
          /** Format: date-time */
          waitingSince: string;
          message: string;
          pauseId?: string;
          /** @enum {string} */
          form?: 'message' | 'approval' | 'select' | 'multi_select';
          options?: {
            id: string;
            label?: string;
            does?: string;
            value?: unknown;
          }[];
          /** @enum {boolean} */
          other?: true;
          recommendation?: {
            option: string;
            why: string;
            /** @enum {string} */
            confidence?: 'low' | 'medium' | 'high';
          };
          artifacts?: {
            /** @enum {string} */
            type: 'archon_artifact';
            run_id: string;
            path: string;
            /** @enum {string} */
            unavailable?: 'missing' | 'empty' | 'unreadable';
          }[];
          /** Format: date-time */
          deadlineAt?: string;
          answer?:
            | {
                text: string;
              }
            | {
                decision: string;
                text: string;
              }
            | {
                decisions: string[];
                text: string;
              };
          answeredVia?: string;
          answeredBy?:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              };
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string}
           */
          answeredByProof?: 'token' | 'declared';
          /** Format: date-time */
          answeredAt?: string;
          labels?: {
            [key: string]: string;
          };
          revision?: number;
          loopQuestionReferences?: {
            [key: string]: string;
          };
          reaskedFrom?: string;
        }
      | {
          /** @enum {string} */
          owner: 'node';
          nodeId: string;
          pauseId: string;
          /** @enum {string} */
          kind: 'quota';
          /** Format: date-time */
          waitingSince: string;
          /** Format: date-time */
          resumeAt: string;
        }
      | {
          /** @enum {string} */
          owner: 'node';
          nodeId: string;
          /** @enum {string} */
          kind: 'children';
          pauseId: string;
          /** Format: date-time */
          waitingSince: string;
          childRunIds: string[];
          unspawnedItems?: number;
        }
      | {
          /** @enum {string} */
          owner: 'loop_group';
          nodeId: string;
          bodyWaitId: string;
          iteration: number;
          sessionId: string | null;
          sessionProvider: string | null;
          bodySessionCursors?: {
            [key: string]: {
              sessionId: string;
              provider: string;
              model?: string;
              lineage?: {
                key: string;
                sessionId: string;
                provider: string;
                model?: string;
              }[];
              resolves?: string[];
            };
          };
          bodySessionCursorAncestry?: {
            [key: string]: {
              [key: string]: {
                sessionId: string;
                provider: string;
                model?: string;
                lineage?: {
                  key: string;
                  sessionId: string;
                  provider: string;
                  model?: string;
                }[];
                resolves?: string[];
              };
            };
          };
          pauseId?: string;
          /** @enum {string} */
          kind: 'time';
          /** Format: date-time */
          waitingSince: string;
          /** Format: date-time */
          resumeAt: string;
        }
      | {
          /** @enum {string} */
          owner: 'loop_group';
          nodeId: string;
          bodyWaitId: string;
          iteration: number;
          sessionId: string | null;
          sessionProvider: string | null;
          bodySessionCursors?: {
            [key: string]: {
              sessionId: string;
              provider: string;
              model?: string;
              lineage?: {
                key: string;
                sessionId: string;
                provider: string;
                model?: string;
              }[];
              resolves?: string[];
            };
          };
          bodySessionCursorAncestry?: {
            [key: string]: {
              [key: string]: {
                sessionId: string;
                provider: string;
                model?: string;
                lineage?: {
                  key: string;
                  sessionId: string;
                  provider: string;
                  model?: string;
                }[];
                resolves?: string[];
              };
            };
          };
          pauseId?: string;
          /** @enum {string} */
          kind: 'event';
          /** Format: date-time */
          waitingSince: string;
          /** Format: date-time */
          resumeAt: string;
          event: string;
          /** Format: date-time */
          signaledAt?: string;
          payload?: unknown;
        }
      | {
          /** @enum {string} */
          owner: 'loop_group';
          nodeId: string;
          bodyWaitId: string;
          iteration: number;
          sessionId: string | null;
          sessionProvider: string | null;
          bodySessionCursors?: {
            [key: string]: {
              sessionId: string;
              provider: string;
              model?: string;
              lineage?: {
                key: string;
                sessionId: string;
                provider: string;
                model?: string;
              }[];
              resolves?: string[];
            };
          };
          bodySessionCursorAncestry?: {
            [key: string]: {
              [key: string]: {
                sessionId: string;
                provider: string;
                model?: string;
                lineage?: {
                  key: string;
                  sessionId: string;
                  provider: string;
                  model?: string;
                }[];
                resolves?: string[];
              };
            };
          };
          /** @enum {string} */
          kind: 'attention';
          /** Format: date-time */
          waitingSince: string;
          message: string;
          pauseId?: string;
          /** @enum {string} */
          form?: 'message' | 'approval' | 'select' | 'multi_select';
          options?: {
            id: string;
            label?: string;
            does?: string;
            value?: unknown;
          }[];
          /** @enum {boolean} */
          other?: true;
          recommendation?: {
            option: string;
            why: string;
            /** @enum {string} */
            confidence?: 'low' | 'medium' | 'high';
          };
          artifacts?: {
            /** @enum {string} */
            type: 'archon_artifact';
            run_id: string;
            path: string;
            /** @enum {string} */
            unavailable?: 'missing' | 'empty' | 'unreadable';
          }[];
          /** Format: date-time */
          deadlineAt?: string;
          answer?:
            | {
                text: string;
              }
            | {
                decision: string;
                text: string;
              }
            | {
                decisions: string[];
                text: string;
              };
          answeredVia?: string;
          answeredBy?:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              };
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string}
           */
          answeredByProof?: 'token' | 'declared';
          /** Format: date-time */
          answeredAt?: string;
          labels?: {
            [key: string]: string;
          };
          revision?: number;
          loopQuestionReferences?: {
            [key: string]: string;
          };
          reaskedFrom?: string;
        };
    RunStopReason: {
      /** @enum {string} */
      reason:
        | 'no_nodes_completed'
        | 'node_error'
        | 'unhandled_error'
        | 'evidence_missing'
        | 'budget_refused'
        | 'source_unavailable'
        | 'not_finalized'
        | 'process_terminated'
        | 'launch_failed'
        | 'run_not_created'
        | 'outcome_unknown'
        | 'checkout_off_branch';
      /** @enum {string} */
      signal?: 'SIGINT' | 'SIGTERM';
      /** @enum {boolean} */
      preflight_refusal?: true;
    };
    CancelledByNodeMetadata: {
      node_id: string;
      reason: string;
    };
    /** @description What a pending run waits for, the run that holds it when one does, and since when. Read only on a pending run: a cancelled or failed start may keep it. */
    StartWait: {
      /** @enum {string} */
      kind: 'checkout' | 'resource' | 'item' | 'install_hold' | 'hold' | 'run_limit';
      heldBy?: string;
      /** Format: date-time */
      since: string;
    };
    /** @description What an active run is doing: its steps, when it last recorded anything (the later of its heartbeat and its newest event), its last agent message and its branch. */
    RunProgress: {
      steps: {
        node_id: string;
        /** @enum {string} */
        state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
        /** Format: date-time */
        started_at?: string;
        duration_ms?: number;
        /** @enum {boolean} */
        command?: true;
        provider?: string;
        model?: string;
        /** @enum {string} */
        tier?: 'small' | 'medium' | 'large';
        /** @enum {string} */
        effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
      }[];
      last_observed_at: string | null;
      silent_by_design: boolean;
      last_message: {
        node_id: string;
        at: string;
        text: string;
        /** @enum {boolean} */
        truncated?: true;
      } | null;
      branch: string | null;
      base_branch: string | null;
    } | null;
    AttentionQueueItem:
      | components['schemas']['AttentionQueueAskItem']
      | components['schemas']['AttentionQueueUsageLimitItem']
      | components['schemas']['AttentionQueueStalledItem']
      | components['schemas']['AttentionQueueUnreadableItem']
      | components['schemas']['AttentionQueueOwnerLostItem']
      | components['schemas']['AttentionQueueOwnerElsewhereItem']
      | components['schemas']['AttentionQueueStoppingItem']
      | components['schemas']['AttentionQueueOverdueWaitItem']
      | components['schemas']['AttentionQueueStoppedItem']
      | components['schemas']['AttentionQueueRunFailedItem']
      | components['schemas']['AttentionQueueRefusedStartItem']
      | components['schemas']['AttentionQueuePreparationLostItem']
      | components['schemas']['AttentionQueueUnreadableStartItem']
      | components['schemas']['AttentionQueueUndrainedStartItem']
      | components['schemas']['AttentionQueueUnmetHoldItem']
      | components['schemas']['AttentionQueueDrainFailedItem']
      | components['schemas']['AttentionQueueUsageLimitedStartItem']
      | components['schemas']['AttentionQueueNoWakerItem']
      | components['schemas']['AttentionQueueUnreadTriggerFilesItem']
      | components['schemas']['AttentionQueueOverdueClockItem']
      | components['schemas']['AttentionQueueEventSourcesItem']
      | components['schemas']['AttentionQueueContainerLeakedItem']
      | components['schemas']['AttentionQueueProcessesLeftItem'];
    /** @description A question or approval a run holds, or an ask a completed run left, with its options and context. An answer closes it. */
    AttentionQueueAskItem: {
      /** @enum {string} */
      kind: 'ask';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run?: {
        id: string;
        workflow: string;
        parentRunId: string | null;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
        node: string;
        occurrence: string;
      };
      message: string;
      name?: string;
      /** @enum {string} */
      form: 'message' | 'approval' | 'select' | 'multi_select';
      options: {
        id: string;
        label?: string;
        does?: string;
        value?: unknown;
        cost?: string;
      }[];
      /** @enum {boolean} */
      other?: true;
      recommendation?: {
        option: string;
        why: string;
        /** @enum {string} */
        confidence?: 'low' | 'medium' | 'high';
      };
      noRecommendation?: string;
      /** Format: date-time */
      deadline?: string;
      context?: string;
      artifacts?: {
        /** @enum {string} */
        type: 'archon_artifact';
        run_id: string;
        path: string;
        /** @enum {string} */
        unavailable?: 'missing' | 'empty' | 'unreadable';
      }[];
      askedIn?: {
        runId: string;
        workflow: string;
      };
      claim?: components['schemas']['AttentionClaim'];
    };
    AttentionClaim: {
      by:
        | {
            /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
            declared: string;
          }
        | {
            /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
            userId: string;
          }
        | null;
      /**
       * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
       * @enum {string|null}
       */
      byProof: 'token' | 'declared' | null;
      /** Format: date-time */
      leaseEnds: string;
    };
    /** @description A run paused on a provider's usage limit, or on a rate limit that outlasted its retries. It tries again by itself at `resetAt`. */
    AttentionQueueUsageLimitItem: {
      /** @enum {string} */
      kind: 'usage_limit';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run: {
        id: string;
        workflow: string;
        parentRunId: string | null;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
        node: string;
      };
      /** Format: date-time */
      resetAt: string;
      provider?: string;
      credential?:
        | {
            vendor: string;
            /** @enum {string} */
            source: 'archon';
            name: string;
          }
        | {
            vendor: string;
            /** @enum {string} */
            source: 'native';
          };
      switchWith?: {
        /** @enum {string} */
        operation: 'credentialUse';
        vendor: string;
      };
    };
    /** @description A running run whose open tool calls or background work made no progress past the configured threshold. The work goes on and nothing ends it by itself: someone ends the turn (`runEndTurn`), stops the named call, or keeps waiting. */
    AttentionQueueStalledItem: {
      /** @enum {string} */
      kind: 'stalled';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run: {
        id: string;
        workflow: string;
        parentRunId: string | null;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
        node: string;
      };
      provider?: string;
      /** Format: date-time */
      quietSince: string;
      calls: {
        toolCallId: string;
        name: string;
        title?: string;
        /** Format: date-time */
        startedAt: string;
        /** Format: date-time */
        lastProgressAt: string;
      }[];
    };
    /** @description A paused run nothing can describe or continue. `cause` says why, `moves` what can be done now (`runResume`, `runAbandon`). With reason `requirement_unmet` the user the run runs as has to connect an account, which `cause` names; a waker or a resume then continues it. With `checkout_unlinked` git does not link the run's worktree to the project's repository, and `cause` says how to repair that; then the same continues it. With `checkout_missing` the host that last tried to continue the run did not find its working directory; wake passes keep trying, and one continues it where the directory exists. With `ai_not_ready` the run's AI configuration or login cannot be used, and `cause` says why; a waker or a resume continues it once that is repaired. A run that was waiting on its child runs needs the resume. */
    AttentionQueueUnreadableItem: {
      /** @enum {string} */
      kind: 'unreadable';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run: {
        id: string;
        workflow: string;
        parentRunId: string | null;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
      };
      /** @enum {string} */
      reason:
        | 'malformed_tool_call_attention'
        | 'paused_without_wait'
        | 'removed_approval_gate'
        | 'wait_without_pause_id'
        | 'child_run_missing'
        | 'child_chain_too_deep'
        | 'source_release_not_continued'
        | 'continuation_given_up'
        | 'requirement_unmet'
        | 'checkout_unlinked'
        | 'ai_not_ready'
        | 'checkout_missing'
        | 'source_home_unknown';
      detail: string;
      cause?: string;
      moves?: components['schemas']['RunMove'][];
    };
    /** @description One move open on a run now. `via` is `server` when an operation of the server can make it, and `terminal` when it has to be made on a machine with `command`: the one that has the container of a run, or the host of an admitted start. `command` is the CLI command either way. */
    RunMove: {
      /** @enum {string} */
      action: 'resume' | 'abandon' | 'execute';
      /** @enum {string} */
      via: 'server' | 'terminal';
      command: string;
    };
    /** @description A run, a sub-run or an admitted start that needs a process to move it, and whose owner is provably gone. It still holds what it held, and the engine never ends it by itself: `cause` says why it is stuck, `moves` what can be done now (`runResume`, `runAbandon`, or running the start on its machine). A parent paused on an unfinished sub-run is not listed; the sub-run is. A sub-run whose process ran on another host is never listed here, because only that host can prove it gone: see `owner_elsewhere`. */
    AttentionQueueOwnerLostItem: {
      /** @enum {string} */
      kind: 'owner_lost';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run: {
        id: string;
        workflow: string;
        parentRunId: string | null;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
      };
      /** @enum {string} */
      observedStatus: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      start?: {
        requestId: string;
        hostId: string;
      };
      stopRequested?: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      };
      cause?: string;
      moves?: components['schemas']['RunMove'][];
    };
    /** @description A sub-run still recorded as running that a paused parent waits for, whose process ran on another host and has not been seen for a while. This machine cannot check that process, so it may still run. On that host, resume the sub-run (`runResume`): it is refused there while the process lives. Only when that host is gone for good, abandon the sub-run (`runAbandon`) and then resume the parent. It closes by itself when the process is seen again or the sub-run ends. */
    AttentionQueueOwnerElsewhereItem: {
      /** @enum {string} */
      kind: 'owner_elsewhere';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run: {
        id: string;
        workflow: string;
        parentRunId: string;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
      };
      owner: {
        host: string;
        pid: number;
      };
      /** Format: date-time */
      lastSeenAt: string;
      /** Format: date-time */
      lastActivityAt: string | null;
    };
    /** @description A run, running or paused, that was asked to stop (`runCancel`, or `runAbandon` of a run above it), until its executor has stopped it and records it cancelled. Any question it had is withdrawn. It asks nothing of anyone and closes by itself; when its executor is gone it is an `owner_lost` item instead. */
    AttentionQueueStoppingItem: {
      /** @enum {string} */
      kind: 'stopping';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      run: {
        id: string;
        workflow: string;
        parentRunId: string | null;
        fanOut: {
          parentRunId: string;
          nodeId: string;
          index: number;
        } | null;
        context: {
          artifactsDir: string | null;
          transcript: string | null;
          workingPath: string | null;
          branch: string | null;
        };
      };
      stopRequested: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      };
    };
    /** @description An item whose waits a completed run left are still open past their deadline. The awaited event, another run of the waiting workflow on the item, or a withdrawal (`attentionWithdraw`) closes it. */
    AttentionQueueOverdueWaitItem: {
      /** @enum {string} */
      kind: 'overdue_wait';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      waitingIn: {
        runId: string;
        workflow: string;
      };
      waits: {
        event: string;
        /** @description The exact value the event will carry, e.g. the full commit id of the change's head; only an event with this value meets the wait. Or { branch: <name> } to wait until that branch has settled green; since_commit says which commits count. */
        about:
          | string
          | {
              /** @description The branch's short name, such as 'dev', not 'refs/heads/dev'. */
              branch: string;
            };
      }[];
      /** Format: date-time */
      deadline: string;
    };
    /** @description An item one of whose steps (not a run that observes the item) failed after launch, or whose newest step completed starting no step and ending nothing, or was cancelled while it was live. The item's end or its merge closes it. A newer step closes one that is no failure as it starts; a failure stays until a later step on the item completes or the run is abandoned (`runAbandon`), and is not listed while a restart or resume of it waits or runs. For a failed run whose outcome is unknown, only its resume (`runResume`) or abandon closes it. */
    AttentionQueueStoppedItem: {
      /** @enum {string} */
      kind: 'stopped';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      stoppedIn: {
        runId: string;
        workflow: string;
        outcome: string | null;
      };
      summary: string | null;
      limit?: {
        name: string;
        starts: number;
        granted: number;
        used: number;
        bindingId: string;
        workflow: string;
        receiptId?: string;
        startId?: string;
      };
      refused?: {
        startId?: string;
        receiptId: string;
        bindingId: string;
        workflow: string;
        reason: string;
        refusedAt: string;
        fileSetting?: {
          setting: string;
          path: string;
          /** @enum {string} */
          origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
          settingsFile?: string;
        };
        checkoutHeld?: {
          runId: string;
          /** @enum {string} */
          waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
          itemKey?: string;
          requestId?: string;
        };
        problem?: string;
        binding?: {
          file: string;
          reason: string;
          fix: string;
        };
        route?:
          | {
              /** @enum {string} */
              kind: 'redeliver';
              deliveryId: string;
            }
          | {
              /** @enum {string} */
              kind: 'resend';
              messageId: string;
            }
          | {
              /** @enum {string} */
              kind: 'readd_label';
              label: string;
            }
          | {
              /** @enum {string} */
              kind: 'wake';
            };
        retryable?: boolean;
      }[];
      handOffIncomplete?: {
        file: string;
        reason: string;
        fix: string;
      }[];
      refusedStarts?: components['schemas']['AttentionQueueRefusedStart'][];
      cause?: string;
      failed?: {
        error: string | null;
        outcomeUnknown?: string[];
        /** @enum {string|null} */
        resumeRefusal:
          | 'files_retired'
          | 'source_unavailable'
          | 'no_checkout'
          | 'checkout_released'
          | 'checkout_missing'
          | 'other_home'
          | 'source_home_unknown'
          | 'budget_refused'
          | 'max_iterations'
          | 'child_limit'
          | 'child_cancelled'
          | null;
        resumeHost?: string;
        childLimits?: {
          workflow: string;
          /** @enum {string} */
          limit: 'budget_refused' | 'max_iterations';
          checkout?: string;
        }[];
      };
      /** @enum {boolean} */
      cancelled?: true;
      /** @enum {boolean} */
      restartable?: true;
      /** @enum {string} */
      restart?: 'record' | 'binding' | 'operator';
    };
    AttentionQueueRefusedStart: {
      /** @description The start's id, which its run has too; null for one an older version recorded */
      startId: string | null;
      receiptId: string;
      bindingId: string;
      hostId: string | null;
      workflow: string | null;
      itemKey: string | null;
      reason: string;
      limit?: {
        name: string;
        starts: number;
        granted: number;
        used: number;
        bindingId: string;
        workflow: string;
        receiptId?: string;
        startId?: string;
      };
      fileSetting?: {
        setting: string;
        path: string;
        /** @enum {string} */
        origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
        settingsFile?: string;
      };
      checkoutHeld?: {
        runId: string;
        /** @enum {string} */
        waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
        itemKey?: string;
        requestId?: string;
      };
      binding?: {
        file: string;
        reason: string;
        fix: string;
      };
      route?:
        | {
            /** @enum {string} */
            kind: 'redeliver';
            deliveryId: string;
          }
        | {
            /** @enum {string} */
            kind: 'resend';
            messageId: string;
          }
        | {
            /** @enum {string} */
            kind: 'readd_label';
            label: string;
          }
        | {
            /** @enum {string} */
            kind: 'wake';
          };
      fault?:
        | {
            /** @enum {string} */
            kind: 'input';
            input: string;
            field: string;
            /** @enum {string} */
            problem: 'missing' | 'unusable';
          }
        | {
            /** @enum {string} */
            kind: 'item';
            field: string;
            /** @enum {string} */
            problem: 'missing' | 'unusable';
          }
        | {
            /** @enum {string} */
            kind: 'wake';
            field: string;
            /** @enum {string} */
            problem: 'missing' | 'unusable';
          }
        | {
            /** @enum {string} */
            kind: 'checkout';
          }
        | {
            /** @enum {string} */
            kind: 'unnamed';
          };
      problem?: string;
      inputs?: string[];
      reasonText: string;
      causedBy?: {
        runId: string;
        workflow: string;
      };
      restartOf?: string;
      timer?: boolean;
      standsAlone?: boolean;
      laterRun?: string;
      retryable: boolean;
    };
    /** @description A failed top-level run that no stop shows: one that observes its item, one that failed at launch, or one on no item. Its restart (`runRestart`), its resume (`runResume`) or a run that supersedes it closes it once that completes, and it is not listed while one of them waits or runs; its abandon (`runAbandon`) closes it too. On an item, so does a later step that completes, and the item's end or merge closes one that did not fail at launch. On no item, no other run of its workflow does, but the failures of one timer (`timer`) are one entry: the timer's next run that completes, or abandoning the run the entry names, closes all of them. */
    AttentionQueueRunFailedItem: {
      /** @enum {string} */
      kind: 'run_failed';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      failedIn: {
        runId: string;
        workflow: string;
      };
      failed: {
        error: string | null;
        outcomeUnknown?: string[];
        /** @enum {string|null} */
        resumeRefusal:
          | 'files_retired'
          | 'source_unavailable'
          | 'no_checkout'
          | 'checkout_released'
          | 'checkout_missing'
          | 'other_home'
          | 'source_home_unknown'
          | 'budget_refused'
          | 'max_iterations'
          | 'child_limit'
          | 'child_cancelled'
          | null;
        resumeHost?: string;
        childLimits?: {
          workflow: string;
          /** @enum {string} */
          limit: 'budget_refused' | 'max_iterations';
          checkout?: string;
        }[];
      };
      timer?: {
        sourceInstanceId: string;
        bindingId: string;
        count: number;
        firstFailedAt: string;
        lastFailedAt: string;
      };
      /** @enum {string} */
      restart?: 'record' | 'binding' | 'operator';
    };
    /** @description A start that was refused, with why and the fix, that nothing has answered since. A later run on the item closes it, unless an event made it (`standsAlone`): that one stays until it is retried, the end of the item hides it only until work opens the item, and `startWithdraw` closes it once a later run on the item is there (`laterRun`). The next start of its rule closes it when a timer made it (`timer`). `startRetry` starts it again when it is retryable. Any other start that names no item is shown by itself until it is retried, a hand start (`runStart`) only when its caller was answered before it was refused. `startWithdraw` also closes one that names no item, without starting it. With `messages`, the item stands for every message that did not fit the same event binding for the same `fault`: a later message that fits does not close it; `startRetry` with `sameFault` starts the `kept` ones, each once, and `startWithdraw` with `sameFault` closes it. */
    AttentionQueueRefusedStartItem: {
      /** @enum {string} */
      kind: 'refused_start';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      start: components['schemas']['AttentionQueueRefusedStart'];
      messages?: {
        source: string;
        count: number;
        kept: number;
        /** Format: date-time */
        firstReceivedAt: string;
        /** Format: date-time */
        lastReceivedAt: string;
      };
    };
    /** @description A binding start whose preparer is provably gone, so nothing prepares it again. `startRecoverPreparation` returns it to pending. */
    AttentionQueuePreparationLostItem: {
      /** @enum {string} */
      kind: 'preparation_lost';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      start: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        itemKey: string | null;
        ownerId: string;
        unread?: string;
      };
    };
    /** @description A queued start whose stored launch does not read, which holds up the starts queued behind it, shown in every scope. Withdrawing it (`startWithdraw`) closes it. Every drain of its host fails while it is queued: once one has, `drainFailed` carries that host's recorded failure and this item stands for the host's `drain_failed`; after withdrawing, the operator drains the host again (on the CLI: `archon trigger drain --host`). */
    AttentionQueueUnreadableStartItem: {
      /** @enum {string} */
      kind: 'unreadable_start';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      start: {
        requestId: string;
        resource: string;
        hostId: string;
        behind: number;
      };
      drainFailed?: {
        cause: string;
        /** Format: date-time */
        failedAt: string;
      };
    };
    /** @description A queued start on a host no drain of this install covers. It waits until that host drains, or until the operator drains that host on the machine (on the CLI: `archon trigger drain --host`). */
    AttentionQueueUndrainedStartItem: {
      /** @enum {string} */
      kind: 'undrained_start';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      start: {
        requestId: string;
        resource: string;
        hostId: string;
        blockerRunId: string | null;
      };
    };
    /** @description A hold on an item until another item has landed or a pull request has merged, which would wait for good unless someone acts: the awaited item ended without a merge, the pull request was closed without merging, reads of a pull request keep failing, or items wait on each other. `cause` says which, and `why` says it in words. What it keeps starts once it is withdrawn (`holdWithdraw` with its `setId`). It takes no answer, and closes by itself when the wait can end again or has ended, or the held item is closed. */
    AttentionQueueUnmetHoldItem: {
      /** @enum {string} */
      kind: 'unmet_hold';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      hold: {
        id: string;
        target:
          | {
              /** @enum {string} */
              scope: 'install';
            }
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'run';
              runId: string;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        setId: string | null;
      };
      until:
        | {
            /** @enum {string} */
            kind: 'item_landed';
            item: {
              id: string;
              projectKey: string;
              key: string;
              title?: string | null;
            };
          }
        | {
            /** @enum {string} */
            kind: 'pull_request_merged';
            pullRequest: string;
          };
      cause:
        | {
            /** @enum {string} */
            kind: 'item_ended';
            item: {
              id: string;
              projectKey: string;
              key: string;
              title?: string | null;
            };
          }
        | {
            /** @enum {string} */
            kind: 'pull_request_closed';
          }
        | {
            /** @enum {string} */
            kind: 'pull_request_unreadable';
            item: {
              id: string;
              projectKey: string;
              key: string;
              title?: string | null;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'waits_on_each_other';
          };
      why: string;
    };
    /** @description A host that could not start work waiting on it, shown in every scope: its last drain failed, which `cause` names, or a fault stopped the preparation of a start there, which the start names as its `reason`. The starts still wait, and the next drain of the host tries them again; once the cause is fixed, the operator drains it (on the CLI: `archon trigger drain --host`). The failed drain of a host with a queued start whose launch does not read is listed as that `unreadable_start` instead. It takes no answer and closes once a drain of the host does not fail and gets past each reason, or nothing waits there. */
    AttentionQueueDrainFailedItem: {
      /** @enum {string} */
      kind: 'drain_failed';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      host: {
        hostId: string;
        cause: string | null;
        /** Format: date-time */
        failedAt: string | null;
      };
      starts: (
        | {
            /** @enum {string} */
            kind: 'trigger';
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            workflow: string | null;
            reason: string | null;
          }
        | {
            /** @enum {string} */
            kind: 'queued';
            requestId: string;
            resource: string;
          }
        | {
            /** @enum {string} */
            kind: 'damaged_receipt';
            document: string;
          }
      )[];
      drainWith: string;
    };
    /** @description A queued start a provider's usage limit holds. The first drain after `resetAt` decides it again. */
    AttentionQueueUsageLimitedStartItem: {
      /** @enum {string} */
      kind: 'usage_limited_start';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      start: {
        requestId: string;
        resource: string;
        hostId: string;
        workflow: string;
      };
      provider: string;
      credential?:
        | {
            vendor: string;
            /** @enum {string} */
            source: 'archon';
            name: string;
          }
        | {
            vendor: string;
            /** @enum {string} */
            source: 'native';
          };
      switchWith?: {
        /** @enum {string} */
        operation: 'credentialUse';
        vendor: string;
      };
      /** Format: date-time */
      resetAt: string;
      heldBy: string;
    };
    /** @description Work only a waker moves, while none runs on this install: `continuations` that are due, event, clock and attention `rules` nothing runs and `starts` nothing drains. At least one of the three is not empty. Starting a waker closes it: the operator runs one of the `wakeWith` commands on the machine. */
    AttentionQueueNoWakerItem: {
      /** @enum {string} */
      kind: 'no_waker';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      continuations: {
        runId: string;
        workflow: string;
        project: {
          key: string;
          codebaseId: string | null;
          name: string;
        } | null;
      }[];
      rules: {
        sourceInstanceId: string;
        bindingId: string;
        file: string;
      }[];
      starts: (
        | {
            /** @enum {string} */
            kind: 'trigger';
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            workflow: string | null;
            reason: string | null;
          }
        | {
            /** @enum {string} */
            kind: 'queued';
            requestId: string;
            resource: string;
          }
        | {
            /** @enum {string} */
            kind: 'damaged_receipt';
            document: string;
          }
      )[];
      lastPass: string | null;
      wakeWith: string[];
    };
    /** @description Trigger files with `on`, `clock` or `attention` that do not read, each refusing only the starts it would make. It closes once each file is fixed or removed. */
    AttentionQueueUnreadTriggerFilesItem: {
      /** @enum {string} */
      kind: 'unread_trigger_files';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      files: {
        file: string;
        reason: string;
        fix: string;
      }[];
    };
    /** @description Clock times that passed without a start. A running watcher starts the last one of each rule, late; the item closes once each has a start, or its file is changed or removed. */
    AttentionQueueOverdueClockItem: {
      /** @enum {string} */
      kind: 'overdue_clock';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      rules: {
        bindingId: string;
        sourceInstanceId: string;
        file: string;
        workflow: string;
        hostId: string;
        scheduledFor: string;
        timeZone: string;
      }[];
      watched: boolean;
      startWith: string[];
    };
    /** @description Event source and binding files that do not load, or an old sources file the install still names. It closes once each file loads or is removed, or the old file is moved. */
    AttentionQueueEventSourcesItem: {
      /** @enum {string} */
      kind: 'event_sources';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      files: {
        file: string;
        reason: string;
        fix: string;
      }[];
    };
    /** @description A managed container an ended run left because its removal failed. `runReleaseContainer` retries the removal; it closes once the container is removed. */
    AttentionQueueContainerLeakedItem: {
      /** @enum {string} */
      kind: 'container_leaked';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      leakedBy: {
        runId: string;
        workflow: string;
      } | null;
      container: {
        envId: string;
        name: string | null;
      };
      error: string;
    };
    /** @description Processes that an agent of an ended run started and left running. Archon ends none by itself: `runEndProcesses` ends them, and the item closes once they are gone. Or why Archon could not look for them. */
    AttentionQueueProcessesLeftItem: {
      /** @enum {string} */
      kind: 'processes_left';
      ref: string;
      project: {
        key: string;
        codebaseId: string | null;
        name: string;
      } | null;
      item?: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      priority: boolean;
      revision: number;
      labels: {
        [key: string]: string;
      };
      /** Format: date-time */
      pausedAt: string | null;
      found:
        | {
            /** @enum {string} */
            state: 'processes';
            run: {
              runId: string;
              workflow: string;
            };
            processes: {
              pid: number;
              startedAt: string;
              command: string;
              cwd: string | null;
            }[];
          }
        | {
            /** @enum {string} */
            state: 'unreadable';
            reason: string;
          };
    };
    AttentionQueueCountsResponse: {
      counts: components['schemas']['AttentionQueueCounts'];
      degraded?: {
        /** @enum {string} */
        type: 'degraded';
        /** @enum {string} */
        reason: 'run_unreadable';
        runId?: string;
      }[];
    };
    AttentionQueueCounts:
      | {
          /** @enum {string} */
          by: 'project';
          counts: {
            project: {
              key: string;
              codebaseId: string | null;
              name: string;
            } | null;
            count: number;
            recommendations?: {
              asked: number;
              answered: number;
              followed: number;
            };
          }[];
        }
      | {
          /** @enum {string} */
          by: 'label';
          key: string;
          counts: {
            value: string | null;
            count: number;
            recommendations?: {
              asked: number;
              answered: number;
              followed: number;
            };
          }[];
        };
    AttentionGetResult: {
      item: components['schemas']['AttentionQueueItem'];
    };
    AttentionRefusalError: {
      error: string;
      refusal: components['schemas']['AttentionRefusal'];
    };
    AttentionRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_ref';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'run_deleted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_closed';
          message: string;
          /** @enum {string} */
          closedAs?: 'answered' | 'withdrawn' | 'replaced' | 'met';
        }
      | {
          /** @enum {string} */
          code: 'item_moved';
          message: string;
          movedTo: string;
        }
      | {
          /** @enum {string} */
          code: 'takes_no_answer';
          message: string;
          item:
            | components['schemas']['AttentionQueueUsageLimitItem']
            | components['schemas']['AttentionQueueStalledItem']
            | components['schemas']['AttentionQueueUnreadableItem']
            | components['schemas']['AttentionQueueOwnerLostItem']
            | components['schemas']['AttentionQueueOwnerElsewhereItem']
            | components['schemas']['AttentionQueueStoppingItem']
            | components['schemas']['AttentionQueueOverdueWaitItem']
            | components['schemas']['AttentionQueueStoppedItem']
            | components['schemas']['AttentionQueueRunFailedItem']
            | components['schemas']['AttentionQueueRefusedStartItem']
            | components['schemas']['AttentionQueuePreparationLostItem']
            | components['schemas']['AttentionQueueUnreadableStartItem']
            | components['schemas']['AttentionQueueUndrainedStartItem']
            | components['schemas']['AttentionQueueUnmetHoldItem']
            | components['schemas']['AttentionQueueDrainFailedItem']
            | components['schemas']['AttentionQueueUsageLimitedStartItem']
            | components['schemas']['AttentionQueueNoWakerItem']
            | components['schemas']['AttentionQueueUnreadTriggerFilesItem']
            | components['schemas']['AttentionQueueOverdueClockItem']
            | components['schemas']['AttentionQueueEventSourcesItem']
            | components['schemas']['AttentionQueueContainerLeakedItem']
            | components['schemas']['AttentionQueueProcessesLeftItem'];
        }
      | {
          /** @enum {string} */
          code: 'not_withdrawable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_event_wait';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_labelable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'already_answered';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'claim_held';
          message: string;
          claim: components['schemas']['AttentionClaim'];
        }
      | {
          /** @enum {string} */
          code: 'answer_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    AttentionAnswerResult:
      | {
          ref: string;
          unchanged: boolean;
          settled?: boolean;
          /** @enum {boolean} */
          nothingStarted?: true;
          starts: {
            receiptId: string;
            /** @enum {string} */
            outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
            reason?: string;
            bindings: {
              /** @description The start's id, which its run has too; null for one an older version recorded */
              startId: string | null;
              bindingId: string;
              hostId: string | null;
              workflow: string | null;
              /** @enum {string} */
              status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
              error: string | null;
              retry: {
                attempts: number;
                at: string;
              } | null;
              retryable: boolean;
              refusal: {
                reason: string;
                limit?: {
                  name: string;
                  starts: number;
                  granted: number;
                  used: number;
                  bindingId: string;
                  workflow: string;
                  receiptId?: string;
                  startId?: string;
                };
                fileSetting?: {
                  setting: string;
                  path: string;
                  /** @enum {string} */
                  origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
                  settingsFile?: string;
                };
                checkoutHeld?: {
                  runId: string;
                  /** @enum {string} */
                  waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
                  itemKey?: string;
                  requestId?: string;
                };
                binding?: {
                  file: string;
                  reason: string;
                  fix: string;
                };
                route?:
                  | {
                      /** @enum {string} */
                      kind: 'redeliver';
                      deliveryId: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'resend';
                      messageId: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'readd_label';
                      label: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'wake';
                    };
                fault?:
                  | {
                      /** @enum {string} */
                      kind: 'input';
                      input: string;
                      field: string;
                      /** @enum {string} */
                      problem: 'missing' | 'unusable';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'item';
                      field: string;
                      /** @enum {string} */
                      problem: 'missing' | 'unusable';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'wake';
                      field: string;
                      /** @enum {string} */
                      problem: 'missing' | 'unusable';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'checkout';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'unnamed';
                    };
                problem?: string;
                inputs?: string[];
              } | null;
              disposition:
                | {
                    /** @enum {string} */
                    status: 'admitted';
                    /** Format: uuid */
                    requestId: string;
                    /** Format: uuid */
                    runId: string;
                  }
                | {
                    /** @enum {string} */
                    status: 'queued';
                    /** Format: uuid */
                    requestId: string;
                    blocker:
                      | {
                          /** @enum {string} */
                          kind: 'run';
                          /** Format: uuid */
                          id: string;
                        }
                      | {
                          /** @enum {string} */
                          kind: 'request';
                          /** Format: uuid */
                          id: string;
                        };
                  }
                | {
                    /** @enum {string} */
                    status: 'skipped';
                    /** Format: uuid */
                    requestId: string;
                    blocker:
                      | {
                          /** @enum {string} */
                          kind: 'run';
                          /** Format: uuid */
                          id: string;
                        }
                      | {
                          /** @enum {string} */
                          kind: 'request';
                          /** Format: uuid */
                          id: string;
                        };
                  }
                | null;
              withdrawn: boolean;
              replacedBy: string | null;
            }[];
            unread?: string;
          }[];
          /** @enum {string} */
          answered: 'ask';
          /** @enum {string} */
          action: 'answer';
          item: components['schemas']['AttentionQueueAskItem'];
        }
      | {
          ref: string;
          /** @enum {string} */
          answered: 'run';
          /** @enum {string} */
          action: 'answer';
          item: components['schemas']['AttentionQueueAskItem'];
          runId: string;
          continuation:
            | {
                /** @enum {string} */
                kind: 'scheduled';
              }
            | {
                /** @enum {string} */
                kind: 'not_scheduled';
                wakeWith: string[];
                resumeCommand: string;
              }
            | {
                /** @enum {string} */
                kind: 'waker_unknown';
                wakeWith: string[];
                resumeCommand: string;
              }
            | {
                /** @enum {string} */
                kind: 'not_continuable';
                resumeCommand: string;
              }
            | {
                /** @enum {string} */
                kind: 'other_home';
                host?: string;
                message: string;
              };
        };
    UserLookupFailure: {
      error: string;
      outcomes?: components['schemas']['UserLookupBatchOutcome'][];
    };
    UserLookupBatchOutcome:
      | {
          runId: string;
          /** @enum {string} */
          outcome: 'applied';
          result: {
            runId: string;
          } & {
            [key: string]: unknown;
          };
        }
      | {
          runId: string;
          /** @enum {string} */
          outcome: 'refused';
          refusal: {
            code: string;
            message: string;
          } & {
            [key: string]: unknown;
          };
        }
      | {
          runId: string;
          /** @enum {string} */
          outcome: 'not_attempted';
        };
    AttentionAnswerInput: {
      ref: string;
      /** @description The option ids to choose: one, or several at a multi_select item; omit for a message form */
      choose?: string[];
      /**
       * @description Accept the option the item recommends, instead of choose
       * @enum {boolean}
       */
      recommended?: true;
      text?: string;
    };
    AttentionWithdrawResult: {
      ref: string;
      unchanged: boolean;
      settled?: boolean;
      /** @enum {boolean} */
      nothingStarted?: true;
      starts: {
        receiptId: string;
        /** @enum {string} */
        outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
        reason?: string;
        bindings: {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          bindingId: string;
          hostId: string | null;
          workflow: string | null;
          /** @enum {string} */
          status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
          error: string | null;
          retry: {
            attempts: number;
            at: string;
          } | null;
          retryable: boolean;
          refusal: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          } | null;
          disposition:
            | {
                /** @enum {string} */
                status: 'admitted';
                /** Format: uuid */
                requestId: string;
                /** Format: uuid */
                runId: string;
              }
            | {
                /** @enum {string} */
                status: 'queued';
                /** Format: uuid */
                requestId: string;
                blocker:
                  | {
                      /** @enum {string} */
                      kind: 'run';
                      /** Format: uuid */
                      id: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'request';
                      /** Format: uuid */
                      id: string;
                    };
              }
            | {
                /** @enum {string} */
                status: 'skipped';
                /** Format: uuid */
                requestId: string;
                blocker:
                  | {
                      /** @enum {string} */
                      kind: 'run';
                      /** Format: uuid */
                      id: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'request';
                      /** Format: uuid */
                      id: string;
                    };
              }
            | null;
          withdrawn: boolean;
          replacedBy: string | null;
        }[];
        unread?: string;
      }[];
      /** @enum {string} */
      action: 'withdraw';
      item: components['schemas']['AttentionQueueItem'];
    };
    AttentionWithdrawInput: {
      /** @description The ask's ref, or wait: followed by a completed run's id, for that run's open waits */
      ref: string;
    };
    AttentionLabelResult: {
      ref: string;
      /** @enum {string} */
      action: 'label';
      runId: string;
      revision: number;
      labels: {
        [key: string]: string;
      };
    };
    AttentionLabelInput:
      | {
          ref: string;
          /** @description The labels to set, each replacing any value its key had */
          set: {
            [key: string]: string;
          };
          /** @description The label keys to remove */
          unset?: string[];
        }
      | {
          ref: string;
          /** @description The label keys to remove */
          unset: string[];
          /** @description The labels to set, each replacing any value its key had */
          set?: {
            [key: string]: string;
          };
        };
    AttentionFeedResult:
      | {
          /** @enum {string} */
          outcome: 'changed';
          cursor: string;
          items: components['schemas']['AttentionQueueItem'][];
          open: string[];
          degraded?: {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'run_unreadable';
            runId?: string;
          }[];
        }
      | {
          /** @enum {string} */
          outcome: 'timeout';
          cursor: string;
        };
    AttentionFeedRefusalError: {
      error: string;
      refusal: components['schemas']['AttentionFeedRefusal'];
    };
    AttentionFeedRefusal:
      | {
          /** @enum {string} */
          code: 'cursor_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    AttentionFeedInput: {
      /** @description The cursor the last batch returned: the batch waits for what changed since it. Without it, the batch is the current set, at once */
      after?: string;
      /** @description With after: how many seconds to wait for a change, at most 240 (the default) */
      timeout?: number;
      /** @description One project, by id, name or key; without it, the whole install */
      project?: string;
      /**
       * @description The whole install
       * @enum {boolean}
       */
      all?: true;
      /** @description Exact label matches; every one must hold */
      label?: {
        [key: string]: string;
      };
    };
    AttentionClaimResult: {
      ref: string;
      /** @enum {string} */
      action: 'claim';
      claim: components['schemas']['AttentionClaim'];
      renewed: boolean;
    };
    AttentionClaimInput: {
      ref: string;
      /** @description How many minutes the claim holds, at most 120 (default 15) */
      minutes?: number;
    };
    AttentionReleaseResult: {
      ref: string;
      /** @enum {string} */
      action: 'release';
      unchanged: boolean;
    };
    AttentionReleaseInput: {
      ref: string;
    };
    WaitSignalResult: {
      ref: string;
      /** @enum {string} */
      action: 'signal';
      runId: string;
      event: string;
      continuation:
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'accepted';
            /** @enum {string} */
            status: 'paused';
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'accepted';
            /** @enum {string} */
            status: 'completed';
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'accepted';
            /** @enum {string} */
            status: 'cancelled_by_node';
            cancelledByNode: {
              nodeId: string;
              reason: string;
            };
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'accepted';
            /** @enum {string} */
            status: 'failed';
            error: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'accepted';
            /** @enum {string} */
            status: 'handed_off';
            /** @enum {string|null} */
            observedStatus: 'pending' | 'running' | 'completed' | 'paused' | null;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'unavailable';
            reason: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'not-accepted';
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'waiting_for_capacity';
            blocker:
              | {
                  /** @enum {string} */
                  kind: 'run';
                  /** Format: uuid */
                  id: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'request';
                  /** Format: uuid */
                  id: string;
                };
            message: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'resource_busy';
            blocker:
              | {
                  /** @enum {string} */
                  kind: 'run';
                  /** Format: uuid */
                  id: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'request';
                  /** Format: uuid */
                  id: string;
                };
            /** @enum {string} */
            refusal: 'failed' | 'paused';
            message: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'run_limit_full';
            message: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind:
              | 'requirement_unmet'
              | 'checkout_unlinked'
              | 'ai_not_ready'
              | 'checkout_missing'
              | 'source_home_unknown';
            message: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'other_home';
            host?: string;
            message: string;
          }
        | {
            runId: string;
            deferError?: string;
            /** @enum {string} */
            kind: 'failed';
            error: string;
          }
        | {
            /** @enum {string} */
            kind: 'scheduled';
            runId: string;
          }
        | {
            /** @enum {string} */
            kind: 'not_scheduled';
            wakeWith: string[];
            resumeCommand: string;
            runId: string;
          }
        | {
            /** @enum {string} */
            kind: 'waker_unknown';
            wakeWith: string[];
            resumeCommand: string;
            runId: string;
          }
        | {
            /** @enum {string} */
            kind: 'not_continuable';
            resumeCommand: string;
            runId: string;
          }
        | {
            /** @enum {string} */
            kind: 'other_home';
            host?: string;
            message: string;
            runId: string;
          };
    };
    WaitSignalInput: {
      /** @description The event wait to signal, by the ref the run shows for it */
      ref: string;
      /** @description The event data the wait's node reads as its payload */
      data?: unknown;
    };
    ProjectListResult: {
      projects: {
        id: string;
        name: string;
        /** @enum {string} */
        kind: 'repo' | 'folder';
        key: string | null;
        path: string;
        baseBranch: string | null;
        problem?: {
          /** @enum {string} */
          kind: 'relative_path' | 'missing_checkout' | 'unreadable_checkout';
          message: string;
        };
        duplicateOf?: {
          id: string;
          name: string;
        };
      }[];
    };
    ProjectRefusalError: {
      error: string;
      refusal: components['schemas']['ProjectRefusal'];
    };
    ProjectRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_a_repository';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'path_missing';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'path_held';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'registration_refused';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'kind_detection_failed';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'name_taken';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'remote_held';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'follow_refused';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'storage_would_move';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'base_branch_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'base_branch_not_found';
          message: string;
        }
      | {
          /** @enum {string} */
          code:
            | 'checkouts_held'
            | 'clone_holds_other_checkouts'
            | 'clone_path_unreadable'
            | 'active_containers'
            | 'active_worktrees'
            | 'registration_changed'
            | 'worktree_cleanup_failed'
            | 'workspace_retained';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ProjectAddResult: {
      project: {
        id: string;
        name: string;
        /** @enum {string} */
        kind: 'repo' | 'folder';
        key: string;
        path: string;
        baseBranch: string | null;
      };
      registered: boolean;
      baseBranchUnchecked?: {
        /** @enum {string} */
        kind: 'ambiguous_remote' | 'remote_unavailable';
        message: string;
      };
    };
    ProjectAddInput:
      | {
          url: string;
          baseBranch?: string;
        }
      | {
          path: string;
          /** @enum {boolean} */
          folder?: true;
          baseBranch?: string;
          name?: string;
        };
    ProjectRenameResult: {
      project: {
        id: string;
        name: string;
      };
      repository?: string;
      remotes?: string[];
    };
    ProjectRenameInput: {
      project: string;
      name: string;
      repository?: string;
    };
    ProjectMoveResult: {
      project: {
        id: string;
        name: string;
        path: string;
      };
      previousPath: string;
      moved: boolean;
    };
    ProjectMoveInput: {
      project: string;
      path: string;
    };
    ProjectSetResult: {
      project: {
        id: string;
        name: string;
      };
      baseBranch: string | null;
      baseBranchUnchecked?: {
        /** @enum {string} */
        kind: 'ambiguous_remote' | 'remote_unavailable';
        message: string;
      };
    };
    ProjectSetInput:
      | {
          project: string;
          baseBranch: string;
        }
      | {
          project: string;
          /** @enum {boolean} */
          clearBaseBranch: true;
        };
    ProjectRemoveResult: {
      removed: {
        id: string;
        name: string;
      };
      keptCheckout?: string;
      keptStorage?: string;
      keptWorktrees?: {
        reason: string;
        paths: string[];
      };
    };
    ProjectRemoveInput: {
      project: string;
      /** @enum {boolean} */
      force?: true;
    };
    WorkflowValidateResult: {
      checked: {
        checkout: string;
        commit: string | null;
        uncommitted:
          | {
              path: string;
              /** @enum {string} */
              change: 'modified' | 'added' | 'deleted' | 'ignored';
            }[]
          | null;
        problem?: string;
      };
      results: {
        workflowName: string;
        filename?: string;
        valid: boolean;
        issues: {
          /** @enum {string} */
          level: 'error' | 'warning' | 'info';
          /** @enum {string} */
          code?: 'shell_output_ref';
          nodeId?: string;
          field: string;
          message: string;
          hint?: string;
          suggestions?: string[];
        }[];
      }[];
      summary: {
        total: number;
        valid: number;
        errors: number;
        warnings: number;
        unchecked: number;
      };
    };
    WorkflowValidateRefusalError: {
      error: string;
      refusal: components['schemas']['WorkflowValidateRefusal'];
    };
    WorkflowValidateRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_checkout';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_workflow';
          message: string;
          suggestions: string[];
          available: string[];
        }
      | {
          /** @enum {string} */
          code: 'config_refused';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    StartRetryResult:
      | {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          retries: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          retriesStartId: string | null;
          bindingId: string;
          replay: boolean;
          granted: boolean;
          bindingRevision: string | null;
          snapshot: boolean;
          start: {
            receiptId: string;
            /** @enum {string} */
            outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
            reason?: string;
            bindings: {
              /** @description The start's id, which its run has too; null for one an older version recorded */
              startId: string | null;
              bindingId: string;
              hostId: string | null;
              workflow: string | null;
              /** @enum {string} */
              status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
              error: string | null;
              retry: {
                attempts: number;
                at: string;
              } | null;
              retryable: boolean;
              refusal: {
                reason: string;
                limit?: {
                  name: string;
                  starts: number;
                  granted: number;
                  used: number;
                  bindingId: string;
                  workflow: string;
                  receiptId?: string;
                  startId?: string;
                };
                fileSetting?: {
                  setting: string;
                  path: string;
                  /** @enum {string} */
                  origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
                  settingsFile?: string;
                };
                checkoutHeld?: {
                  runId: string;
                  /** @enum {string} */
                  waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
                  itemKey?: string;
                  requestId?: string;
                };
                binding?: {
                  file: string;
                  reason: string;
                  fix: string;
                };
                route?:
                  | {
                      /** @enum {string} */
                      kind: 'redeliver';
                      deliveryId: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'resend';
                      messageId: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'readd_label';
                      label: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'wake';
                    };
                fault?:
                  | {
                      /** @enum {string} */
                      kind: 'input';
                      input: string;
                      field: string;
                      /** @enum {string} */
                      problem: 'missing' | 'unusable';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'item';
                      field: string;
                      /** @enum {string} */
                      problem: 'missing' | 'unusable';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'wake';
                      field: string;
                      /** @enum {string} */
                      problem: 'missing' | 'unusable';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'checkout';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'unnamed';
                    };
                problem?: string;
                inputs?: string[];
              } | null;
              disposition:
                | {
                    /** @enum {string} */
                    status: 'admitted';
                    /** Format: uuid */
                    requestId: string;
                    /** Format: uuid */
                    runId: string;
                  }
                | {
                    /** @enum {string} */
                    status: 'queued';
                    /** Format: uuid */
                    requestId: string;
                    blocker:
                      | {
                          /** @enum {string} */
                          kind: 'run';
                          /** Format: uuid */
                          id: string;
                        }
                      | {
                          /** @enum {string} */
                          kind: 'request';
                          /** Format: uuid */
                          id: string;
                        };
                  }
                | {
                    /** @enum {string} */
                    status: 'skipped';
                    /** Format: uuid */
                    requestId: string;
                    blocker:
                      | {
                          /** @enum {string} */
                          kind: 'run';
                          /** Format: uuid */
                          id: string;
                        }
                      | {
                          /** @enum {string} */
                          kind: 'request';
                          /** Format: uuid */
                          id: string;
                        };
                  }
                | null;
              withdrawn: boolean;
              replacedBy: string | null;
            }[];
            unread?: string;
          };
        }
      | {
          bindingId: string;
          started: {
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            retries: string;
            replay: boolean;
            start: {
              receiptId: string;
              /** @enum {string} */
              outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
              reason?: string;
              bindings: {
                /** @description The start's id, which its run has too; null for one an older version recorded */
                startId: string | null;
                bindingId: string;
                hostId: string | null;
                workflow: string | null;
                /** @enum {string} */
                status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
                error: string | null;
                retry: {
                  attempts: number;
                  at: string;
                } | null;
                retryable: boolean;
                refusal: {
                  reason: string;
                  limit?: {
                    name: string;
                    starts: number;
                    granted: number;
                    used: number;
                    bindingId: string;
                    workflow: string;
                    receiptId?: string;
                    startId?: string;
                  };
                  fileSetting?: {
                    setting: string;
                    path: string;
                    /** @enum {string} */
                    origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
                    settingsFile?: string;
                  };
                  checkoutHeld?: {
                    runId: string;
                    /** @enum {string} */
                    waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
                    itemKey?: string;
                    requestId?: string;
                  };
                  binding?: {
                    file: string;
                    reason: string;
                    fix: string;
                  };
                  route?:
                    | {
                        /** @enum {string} */
                        kind: 'redeliver';
                        deliveryId: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'resend';
                        messageId: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'readd_label';
                        label: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'wake';
                      };
                  fault?:
                    | {
                        /** @enum {string} */
                        kind: 'input';
                        input: string;
                        field: string;
                        /** @enum {string} */
                        problem: 'missing' | 'unusable';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'item';
                        field: string;
                        /** @enum {string} */
                        problem: 'missing' | 'unusable';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'wake';
                        field: string;
                        /** @enum {string} */
                        problem: 'missing' | 'unusable';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'checkout';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'unnamed';
                      };
                  problem?: string;
                  inputs?: string[];
                } | null;
                disposition:
                  | {
                      /** @enum {string} */
                      status: 'admitted';
                      /** Format: uuid */
                      requestId: string;
                      /** Format: uuid */
                      runId: string;
                    }
                  | {
                      /** @enum {string} */
                      status: 'queued';
                      /** Format: uuid */
                      requestId: string;
                      blocker:
                        | {
                            /** @enum {string} */
                            kind: 'run';
                            /** Format: uuid */
                            id: string;
                          }
                        | {
                            /** @enum {string} */
                            kind: 'request';
                            /** Format: uuid */
                            id: string;
                          };
                    }
                  | {
                      /** @enum {string} */
                      status: 'skipped';
                      /** Format: uuid */
                      requestId: string;
                      blocker:
                        | {
                            /** @enum {string} */
                            kind: 'run';
                            /** Format: uuid */
                            id: string;
                          }
                        | {
                            /** @enum {string} */
                            kind: 'request';
                            /** Format: uuid */
                            id: string;
                          };
                    }
                  | null;
                withdrawn: boolean;
                replacedBy: string | null;
              }[];
              unread?: string;
            };
          }[];
          notStarted: {
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            reason: string;
            start?: {
              /** @description The start's id, which its run has too; null for one an older version recorded */
              startId: string | null;
              receiptId: string;
              command: string;
            };
          }[];
        };
    StartRetryRefusalError: {
      error: string;
      refusal: components['schemas']['StartRetryRefusal'];
    };
    StartRetryRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_start';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_refused';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'binding_required';
          message: string;
          refused: string[];
        }
      | {
          /** @enum {string} */
          code: 'not_retryable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_message_fault';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'refused_again';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          replay: boolean;
          reason: string;
          refusal?: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          };
          bindingRevision: string | null;
          snapshot: boolean;
        }
      | {
          /** @enum {string} */
          code: 'start_unreadable';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
        }
      | {
          /** @enum {string} */
          code: 'start_not_prepared';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          retry: {
            /** @enum {string} */
            by: 'this_server' | 'installed_version' | 'running_process' | 'nothing' | 'unknown';
            command: string;
            wakeWith?: string[];
            notBefore?: string;
          };
        }
      | {
          /** @enum {string} */
          code: 'not_grantable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    StartRetryInput:
      | {
          /** @description The refused start, by the id attention or the trigger list gives, or its receipt */
          start: string;
          /** @description The refused binding; needed only when start is a receipt that refused several */
          binding?: string;
          /** @description Allow this start one more time past the start limit that refused it, recording who granted it; only for a refusal at a start limit that still stops its item, once per refusal */
          grant?: boolean;
        }
      | {
          /** @description The refused start, by the id attention or the trigger list gives, or its receipt */
          start: string;
          /** @description The refused binding; needed only when start is a receipt that refused several */
          binding?: string;
          /**
           * @description Start every kept message its event binding refused for the same fault, up to this one, as attention lists them in one entry: each once, by the binding as it is now
           * @enum {boolean}
           */
          sameFault: true;
        };
    StartWithdrawResult:
      | {
          startId: string;
          requestId: string;
          /** @enum {string} */
          source: 'released';
        }
      | {
          startId: string;
          requestId: string;
          /** @enum {string} */
          source: 'unreadable_launch';
        }
      | {
          startId: string;
          requestId: string;
          /** @enum {string} */
          source: 'left';
          problem: string;
        }
      | {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          bindingId: string;
          /** @enum {string} */
          source: 'not_captured';
          /** @enum {string} */
          from: 'unprepared' | 'refused';
          messages?: number;
        };
    StartWithdrawRefusalError: {
      error: string;
      refusal: components['schemas']['StartWithdrawRefusal'];
    };
    StartWithdrawRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_start';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_queued';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'stops_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'preparing';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_message_fault';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'binding_required';
          message: string;
          bindings: string[];
        }
      | {
          /** @enum {string} */
          code: 'start_unreadable';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    StartWithdrawInput: {
      /** @description The start to withdraw, by its id, or its receipt */
      start: string;
      /** @description The binding whose start to withdraw; needed only when start is a receipt that has several that can be */
      binding?: string;
      /**
       * @description Withdraw every message its event binding refused for the same fault, up to this one, as attention lists them in one entry
       * @enum {boolean}
       */
      sameFault?: true;
    };
    StartRecoverPreparationResult: {
      /** @description The start's id, which its run has too; null for one an older version recorded */
      startId: string | null;
      receiptId: string;
      bindingId: string;
    };
    StartRecoverPreparationRefusalError: {
      error: string;
      refusal: components['schemas']['StartRecoverPreparationRefusal'];
    };
    StartRecoverPreparationRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_start';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'binding_required';
          message: string;
          bindings: string[];
        }
      | {
          /** @enum {string} */
          code: 'owner_changed';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    StartRecoverPreparationInput: {
      /** @description The start stuck in preparation, by its id, or its receipt */
      start: string;
      /** @description The binding stuck in preparation; needed only when start is a receipt of several */
      binding?: string;
      /** @description The preparation owner the start records */
      owner: string;
      /**
       * @description Confirm the recorded owner process has stopped
       * @enum {boolean}
       */
      yes: true;
    };
    TriggerRetryHandOffResult: {
      ref: string;
      runId: string;
      files: (
        | {
            file: string;
            /** @enum {string} */
            status: 'handed_on';
            starts: {
              receiptId: string;
              /** @enum {string} */
              outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
              reason?: string;
              bindings: {
                /** @description The start's id, which its run has too; null for one an older version recorded */
                startId: string | null;
                bindingId: string;
                hostId: string | null;
                workflow: string | null;
                /** @enum {string} */
                status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
                error: string | null;
                retry: {
                  attempts: number;
                  at: string;
                } | null;
                retryable: boolean;
                refusal: {
                  reason: string;
                  limit?: {
                    name: string;
                    starts: number;
                    granted: number;
                    used: number;
                    bindingId: string;
                    workflow: string;
                    receiptId?: string;
                    startId?: string;
                  };
                  fileSetting?: {
                    setting: string;
                    path: string;
                    /** @enum {string} */
                    origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
                    settingsFile?: string;
                  };
                  checkoutHeld?: {
                    runId: string;
                    /** @enum {string} */
                    waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
                    itemKey?: string;
                    requestId?: string;
                  };
                  binding?: {
                    file: string;
                    reason: string;
                    fix: string;
                  };
                  route?:
                    | {
                        /** @enum {string} */
                        kind: 'redeliver';
                        deliveryId: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'resend';
                        messageId: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'readd_label';
                        label: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'wake';
                      };
                  fault?:
                    | {
                        /** @enum {string} */
                        kind: 'input';
                        input: string;
                        field: string;
                        /** @enum {string} */
                        problem: 'missing' | 'unusable';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'item';
                        field: string;
                        /** @enum {string} */
                        problem: 'missing' | 'unusable';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'wake';
                        field: string;
                        /** @enum {string} */
                        problem: 'missing' | 'unusable';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'checkout';
                      }
                    | {
                        /** @enum {string} */
                        kind: 'unnamed';
                      };
                  problem?: string;
                  inputs?: string[];
                } | null;
                disposition:
                  | {
                      /** @enum {string} */
                      status: 'admitted';
                      /** Format: uuid */
                      requestId: string;
                      /** Format: uuid */
                      runId: string;
                    }
                  | {
                      /** @enum {string} */
                      status: 'queued';
                      /** Format: uuid */
                      requestId: string;
                      blocker:
                        | {
                            /** @enum {string} */
                            kind: 'run';
                            /** Format: uuid */
                            id: string;
                          }
                        | {
                            /** @enum {string} */
                            kind: 'request';
                            /** Format: uuid */
                            id: string;
                          };
                    }
                  | {
                      /** @enum {string} */
                      status: 'skipped';
                      /** Format: uuid */
                      requestId: string;
                      blocker:
                        | {
                            /** @enum {string} */
                            kind: 'run';
                            /** Format: uuid */
                            id: string;
                          }
                        | {
                            /** @enum {string} */
                            kind: 'request';
                            /** Format: uuid */
                            id: string;
                          };
                    }
                  | null;
                withdrawn: boolean;
                replacedBy: string | null;
              }[];
              unread?: string;
            }[];
          }
        | {
            file: string;
            /** @enum {string} */
            status: 'replay';
          }
        | {
            file: string;
            /** @enum {string} */
            status: 'still_unread';
            reason: string;
            fix: string;
          }
        | {
            file: string;
            /** @enum {string} */
            status: 'waits_for_asks';
          }
      )[];
    };
    TriggerRetryHandOffRefusalError: {
      error: string;
      refusal: components['schemas']['TriggerRetryHandOffRefusal'];
    };
    TriggerRetryHandOffRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_ref';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_incomplete';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_handed_on';
          message: string;
          files: (
            | {
                file: string;
                /** @enum {string} */
                status: 'still_unread';
                reason: string;
                fix: string;
              }
            | {
                file: string;
                /** @enum {string} */
                status: 'waits_for_asks';
              }
          )[];
        }
      | {
          /** @enum {string} */
          code: 'end_unreadable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    TriggerRetryHandOffInput: {
      /** @description The stopped item whose hand-off is incomplete, by the ref the attention queue lists */
      ref: string;
    };
    EventListResult: {
      directory: string;
      sources: {
        sourceInstanceId: string;
        file: string;
        module: string;
        everySeconds: number | null;
        loaded: boolean;
      }[];
      projects: {
        project: {
          id: string;
          name: string;
        } | null;
        events: {
          sourceInstanceId: string;
          bindingId: string;
          file: string;
          described: boolean;
          event: string | null;
          repo: {
            host: string;
            path: string;
          } | null;
          workflow: string | null;
          cwd: string | null;
          labels: {
            label: string;
            labellers: string[] | null;
          }[];
          settings: {
            label?: string;
            labellers?: string[];
          };
          pack: {
            key: string;
            repository: string;
            binding: string;
            version?: string;
            digest?: string;
            applied?: boolean;
            byHand?: boolean;
          } | null;
          observed: boolean | null;
          everySeconds: number | null;
          delivered: boolean | null;
          keptBy: string[];
          reason: string | null;
          lastRead: string | null;
          lastFailure: {
            at: string;
            error: string;
          } | null;
          fault: {
            file: string;
            reason: string;
            fix: string;
          } | null;
        }[];
        clocks: {
          bindingId: string;
          file: string;
          workflow: string;
          cwd: string;
          pack: {
            key: string;
            repository: string;
            binding: string;
            version?: string;
            digest?: string;
            applied?: boolean;
            byHand?: boolean;
          } | null;
          timeZone: string;
          next: string;
          last: {
            scheduledFor: string;
            /** @enum {string} */
            standing: 'recorded' | 'before_rule' | 'owed';
            recordedAt: string | null;
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string | null;
          };
        }[];
        attention: {
          bindingId: string;
          file: string;
          workflow: string;
          cwd: string;
          pack: {
            key: string;
            repository: string;
            binding: string;
            version?: string;
            digest?: string;
            applied?: boolean;
            byHand?: boolean;
          } | null;
          minIntervalSeconds: number;
          last: {
            recordedAt: string;
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
          } | null;
          waiting: number;
        }[];
        fires: {
          bindingId: string;
          file: string;
          workflow: string;
          cwd: string;
          pack: {
            key: string;
            repository: string;
            binding: string;
            version?: string;
            digest?: string;
            applied?: boolean;
            byHand?: boolean;
          } | null;
          command: string;
        }[];
      }[];
      watchers: {
        name: string;
        kind: string;
        /** @enum {string} */
        standing: 'running' | 'ended' | 'unconfirmed';
        at: string;
        record: string;
        differences: string[];
      }[];
      faults: {
        file: string;
        reason: string;
        fix: string;
      }[];
      oldSources: {
        file: string;
        reason: string;
        fix: string;
      }[];
      olderWakers: {
        pid: number;
        at: string;
      }[];
      unknownKeys: {
        file: string;
        keys: string[];
      }[];
    };
    EventListRefusalError: {
      error: string;
      refusal: components['schemas']['EventListRefusal'];
    };
    EventListRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunCancelResult: {
      runs: (
        | {
            runId: string;
            workflowName: string;
            cleanupWarnings: string[];
            /** @enum {string} */
            stop: 'pending';
          }
        | {
            runId: string;
            workflowName: string;
            cleanupWarnings: string[];
            /** @enum {string} */
            stop: 'stopping';
            cascadeFailures?: number;
          }
        | {
            runId: string;
            workflowName: string;
            cleanupWarnings: string[];
            /** @enum {string} */
            stop: 'stopped';
            pid: number;
            cascadeFailures?: number;
            blockedParentRunId?: string;
          }
      )[];
    };
    RunCancelRefusalError: {
      error: string;
      refusal: components['schemas']['RunCancelRefusal'];
    };
    RunCancelRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_unreadable';
          message: string;
          runIds: string[];
        }
      | {
          /** @enum {string} */
          code: 'no_run';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'several_runs';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_running';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'starting';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_owner_answered';
          message: string;
          runId: string;
          /** @enum {string} */
          next?: 'abandon';
        }
      | {
          /** @enum {string} */
          code: 'not_stopped';
          message: string;
          runId: string;
          /** @enum {string} */
          next?: 'abandon';
        }
      | {
          /** @enum {string} */
          code: 'some_refused';
          message: string;
          cancelled: (
            | {
                runId: string;
                workflowName: string;
                cleanupWarnings: string[];
                /** @enum {string} */
                stop: 'pending';
              }
            | {
                runId: string;
                workflowName: string;
                cleanupWarnings: string[];
                /** @enum {string} */
                stop: 'stopping';
                cascadeFailures?: number;
              }
            | {
                runId: string;
                workflowName: string;
                cleanupWarnings: string[];
                /** @enum {string} */
                stop: 'stopped';
                pid: number;
                cascadeFailures?: number;
                blockedParentRunId?: string;
              }
          )[];
          refused: {
            runId: string;
            refusal:
              | {
                  /** @enum {string} */
                  code: 'not_permitted';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'not_running';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'starting';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'no_owner_answered';
                  message: string;
                  runId: string;
                  /** @enum {string} */
                  next?: 'abandon';
                }
              | {
                  /** @enum {string} */
                  code: 'not_stopped';
                  message: string;
                  runId: string;
                  /** @enum {string} */
                  next?: 'abandon';
                };
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunCancelInput:
      | {
          run: string;
        }
      | {
          /** @description With item: the project the item is in, by id, name or key */
          project: string;
          /** @description Instead of run: the item whose run to act on */
          item: string;
          /**
           * @description With item: act on each of the item's matching runs, not only one
           * @enum {boolean}
           */
          all?: true;
        };
    RunAbandonResult: {
      runs: {
        runId: string;
        workflowName: string;
        cancelled: boolean;
        owner:
          | {
              /** @enum {string} */
              outcome: 'stopped';
              pid: number;
            }
          | {
              /** @enum {string} */
              outcome: 'no_owner_answered';
              detail: string;
              thisHost: string;
              thisUid: number | null;
              recordedOwner: {
                host: string;
                pid: number;
                uid?: number;
              } | null;
              lastActivityAt: string | null;
            };
        releasedWorktrees: {
          path: string;
          branch: string;
          branchDeleted: boolean;
        }[];
        cleanupWarnings: string[];
        cascadeFailures?: number;
        blockedParentRunId?: string;
        openRestart?: {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          /** @enum {string} */
          status: 'admitted' | 'queued' | 'pending';
          runId: string | null;
          receiptId: string;
          withdrawCommand?: string;
        };
        restartCommand?: string;
      }[];
    };
    RunAbandonRefusalError: {
      error: string;
      refusal: components['schemas']['RunAbandonRefusal'];
    };
    RunAbandonRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_unreadable';
          message: string;
          runIds: string[];
        }
      | {
          /** @enum {string} */
          code: 'no_run';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'several_runs';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_running';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_stopped';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'some_refused';
          message: string;
          abandoned: {
            runId: string;
            workflowName: string;
            cancelled: boolean;
            owner:
              | {
                  /** @enum {string} */
                  outcome: 'stopped';
                  pid: number;
                }
              | {
                  /** @enum {string} */
                  outcome: 'no_owner_answered';
                  detail: string;
                  thisHost: string;
                  thisUid: number | null;
                  recordedOwner: {
                    host: string;
                    pid: number;
                    uid?: number;
                  } | null;
                  lastActivityAt: string | null;
                };
            releasedWorktrees: {
              path: string;
              branch: string;
              branchDeleted: boolean;
            }[];
            cleanupWarnings: string[];
            cascadeFailures?: number;
            blockedParentRunId?: string;
            openRestart?: {
              /** @description The start's id, which its run has too; null for one an older version recorded */
              startId: string | null;
              /** @enum {string} */
              status: 'admitted' | 'queued' | 'pending';
              runId: string | null;
              receiptId: string;
              withdrawCommand?: string;
            };
            restartCommand?: string;
          }[];
          refused: {
            runId: string;
            refusal:
              | {
                  /** @enum {string} */
                  code: 'not_permitted';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'not_running';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'not_stopped';
                  message: string;
                };
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunAbandonInput:
      | {
          run: string;
        }
      | {
          /** @description With item: the project the item is in, by id, name or key */
          project: string;
          /** @description Instead of run: the item whose run to act on */
          item: string;
          /**
           * @description With item: act on each of the item's matching runs, not only one
           * @enum {boolean}
           */
          all?: true;
        };
    RunPauseResult: {
      runs: {
        runId: string;
        workflowName: string;
        requestedAt: string;
        alreadyRequested: boolean;
      }[];
    };
    RunPauseRefusalError: {
      error: string;
      refusal: components['schemas']['RunPauseRefusal'];
    };
    RunPauseRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_unreadable';
          message: string;
          runIds: string[];
        }
      | {
          /** @enum {string} */
          code: 'no_run';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'several_runs';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_running';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'sub_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_owner_answered';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'owner_unreachable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'some_refused';
          message: string;
          requested: {
            runId: string;
            workflowName: string;
            requestedAt: string;
            alreadyRequested: boolean;
          }[];
          refused: {
            runId: string;
            refusal:
              | {
                  /** @enum {string} */
                  code: 'not_permitted';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'not_running';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'sub_run';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'no_owner_answered';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'owner_unreachable';
                  message: string;
                };
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunPauseInput:
      | {
          run: string;
        }
      | {
          /** @description With item: the project the item is in, by id, name or key */
          project: string;
          /** @description Instead of run: the item whose run to act on */
          item: string;
          /**
           * @description With item: act on each of the item's matching runs, not only one
           * @enum {boolean}
           */
          all?: true;
        };
    RunResumeResult: {
      runs: {
        runId: string;
        workflowName: string;
        /** @enum {string} */
        from: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      }[];
    };
    RunResumeRefusalError: {
      error: string;
      refusal: components['schemas']['RunResumeRefusal'];
    };
    RunResumeRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_unreadable';
          message: string;
          runIds: string[];
        }
      | {
          /** @enum {string} */
          code: 'no_run';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'several_runs';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_resumable';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
          restartCommand?: string;
        }
      | {
          /** @enum {string} */
          code: 'awaiting_answer';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
        }
      | {
          /** @enum {string} */
          code: 'live_owner';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'owner_unreachable';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'already_continuing';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'resource_busy';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
          holderRunId?: string;
          /** @enum {string} */
          state: 'failed' | 'paused' | 'waiting';
        }
      | {
          /** @enum {string} */
          code: 'item_held';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
          holderRunId: string;
        }
      | {
          /** @enum {string} */
          code: 'checkout_held';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
          holderRunId: string;
        }
      | {
          /** @enum {string} */
          code: 'run_limit_full';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'held';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
          holds: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'run_files_retired';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
        }
      | {
          /** @enum {string} */
          code: 'checkout_released';
          message: string;
          /** @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host */
          final: boolean;
          gone: boolean;
          restartCommand?: string;
        }
      | {
          /** @enum {string} */
          code: 'checkout_missing';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
          path: string;
          restartCommand?: string;
        }
      | {
          /** @enum {string} */
          code: 'checkout_unlinked';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'checkout_unverified';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'ai_not_ready';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
        }
      | {
          /** @enum {string} */
          code: 'source_unavailable';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
          restartCommand?: string;
        }
      | {
          /** @enum {string} */
          code: 'other_home';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
          host?: string;
        }
      | {
          /** @enum {string} */
          code: 'source_home_unknown';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
        }
      | {
          /** @enum {string} */
          code: 'requirement_unmet';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: false;
          /** @enum {string} */
          requirement: 'github';
          runAsUserId: string;
        }
      | {
          /** @enum {string} */
          code: 'not_continuable_here';
          message: string;
          /**
           * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
           * @enum {boolean}
           */
          final: true;
          reason: string;
        }
      | {
          /** @enum {string} */
          code: 'some_refused';
          message: string;
          resumed: {
            runId: string;
            workflowName: string;
            /** @enum {string} */
            from: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          }[];
          refused: {
            runId: string;
            refusal:
              | {
                  /** @enum {string} */
                  code: 'not_permitted';
                  message: string;
                }
              | {
                  /** @enum {string} */
                  code: 'not_resumable';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                  restartCommand?: string;
                }
              | {
                  /** @enum {string} */
                  code: 'awaiting_answer';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                }
              | {
                  /** @enum {string} */
                  code: 'live_owner';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'owner_unreachable';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'already_continuing';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'resource_busy';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                  holderRunId?: string;
                  /** @enum {string} */
                  state: 'failed' | 'paused' | 'waiting';
                }
              | {
                  /** @enum {string} */
                  code: 'item_held';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                  holderRunId: string;
                }
              | {
                  /** @enum {string} */
                  code: 'checkout_held';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                  holderRunId: string;
                }
              | {
                  /** @enum {string} */
                  code: 'run_limit_full';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'held';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                  holds: {
                    id: string;
                    target:
                      | {
                          /** @enum {string} */
                          scope: 'install';
                        }
                      | {
                          /** @enum {string} */
                          scope: 'project';
                          projectKey: string;
                          project: {
                            id: string;
                            name: string;
                          } | null;
                        }
                      | {
                          /** @enum {string} */
                          scope: 'item';
                          item: {
                            id: string;
                            projectKey: string;
                            key: string;
                            title?: string | null;
                          };
                          project: {
                            id: string;
                            name: string;
                          } | null;
                        }
                      | {
                          /** @enum {string} */
                          scope: 'run';
                          runId: string;
                        };
                    setBy: string;
                    /** Format: date-time */
                    setAt: string;
                    reason: string | null;
                    setId: string | null;
                    until:
                      | {
                          /** @enum {string} */
                          kind: 'item_landed';
                          item: {
                            id: string;
                            projectKey: string;
                            key: string;
                            title?: string | null;
                          };
                          read: {
                            /** @enum {string} */
                            answer: 'not_yet' | 'met' | 'cannot';
                            why: string;
                            /** Format: date-time */
                            at: string;
                          };
                        }
                      | {
                          /** @enum {string} */
                          kind: 'pull_request_merged';
                          pullRequest: string;
                          read: {
                            /** @enum {string} */
                            answer: 'not_yet' | 'met' | 'cannot';
                            why: string;
                            /** Format: date-time */
                            at: string;
                          };
                        }
                      | {
                          /** @enum {string} */
                          kind: 'unreadable';
                          read: {
                            /** @enum {string} */
                            answer: 'not_yet' | 'met' | 'cannot';
                            why: string;
                            /** Format: date-time */
                            at: string;
                          };
                        }
                      | null;
                  }[];
                }
              | {
                  /** @enum {string} */
                  code: 'run_files_retired';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                }
              | {
                  /** @enum {string} */
                  code: 'checkout_released';
                  message: string;
                  /** @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host */
                  final: boolean;
                  gone: boolean;
                  restartCommand?: string;
                }
              | {
                  /** @enum {string} */
                  code: 'checkout_missing';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                  path: string;
                  restartCommand?: string;
                }
              | {
                  /** @enum {string} */
                  code: 'checkout_unlinked';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'checkout_unverified';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'ai_not_ready';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                }
              | {
                  /** @enum {string} */
                  code: 'source_unavailable';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                  restartCommand?: string;
                }
              | {
                  /** @enum {string} */
                  code: 'other_home';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                  host?: string;
                }
              | {
                  /** @enum {string} */
                  code: 'source_home_unknown';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                }
              | {
                  /** @enum {string} */
                  code: 'requirement_unmet';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: false;
                  /** @enum {string} */
                  requirement: 'github';
                  runAsUserId: string;
                }
              | {
                  /** @enum {string} */
                  code: 'not_continuable_here';
                  message: string;
                  /**
                   * @description True when resuming again cannot work until something else changes the run: it must be answered, restarted or abandoned instead, or resumed on another host
                   * @enum {boolean}
                   */
                  final: true;
                  reason: string;
                };
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunResumeInput:
      | {
          run: string;
        }
      | {
          /** @description With item: the project the item is in, by id, name or key */
          project: string;
          /** @description Instead of run: the item whose run to act on */
          item: string;
          /**
           * @description With item: act on each of the item's matching runs, not only one
           * @enum {boolean}
           */
          all?: true;
        };
    RunRestartResult: {
      runs: {
        runId: string;
        workflowName: string;
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        /** @enum {string} */
        status: 'admitted' | 'queued' | 'pending';
        newRunId: string | null;
        start: {
          receiptId: string;
          /** @enum {string} */
          outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
          reason?: string;
          bindings: {
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            bindingId: string;
            hostId: string | null;
            workflow: string | null;
            /** @enum {string} */
            status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
            error: string | null;
            retry: {
              attempts: number;
              at: string;
            } | null;
            retryable: boolean;
            refusal: {
              reason: string;
              limit?: {
                name: string;
                starts: number;
                granted: number;
                used: number;
                bindingId: string;
                workflow: string;
                receiptId?: string;
                startId?: string;
              };
              fileSetting?: {
                setting: string;
                path: string;
                /** @enum {string} */
                origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
                settingsFile?: string;
              };
              checkoutHeld?: {
                runId: string;
                /** @enum {string} */
                waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
                itemKey?: string;
                requestId?: string;
              };
              binding?: {
                file: string;
                reason: string;
                fix: string;
              };
              route?:
                | {
                    /** @enum {string} */
                    kind: 'redeliver';
                    deliveryId: string;
                  }
                | {
                    /** @enum {string} */
                    kind: 'resend';
                    messageId: string;
                  }
                | {
                    /** @enum {string} */
                    kind: 'readd_label';
                    label: string;
                  }
                | {
                    /** @enum {string} */
                    kind: 'wake';
                  };
              fault?:
                | {
                    /** @enum {string} */
                    kind: 'input';
                    input: string;
                    field: string;
                    /** @enum {string} */
                    problem: 'missing' | 'unusable';
                  }
                | {
                    /** @enum {string} */
                    kind: 'item';
                    field: string;
                    /** @enum {string} */
                    problem: 'missing' | 'unusable';
                  }
                | {
                    /** @enum {string} */
                    kind: 'wake';
                    field: string;
                    /** @enum {string} */
                    problem: 'missing' | 'unusable';
                  }
                | {
                    /** @enum {string} */
                    kind: 'checkout';
                  }
                | {
                    /** @enum {string} */
                    kind: 'unnamed';
                  };
              problem?: string;
              inputs?: string[];
            } | null;
            disposition:
              | {
                  /** @enum {string} */
                  status: 'admitted';
                  /** Format: uuid */
                  requestId: string;
                  /** Format: uuid */
                  runId: string;
                }
              | {
                  /** @enum {string} */
                  status: 'queued';
                  /** Format: uuid */
                  requestId: string;
                  blocker:
                    | {
                        /** @enum {string} */
                        kind: 'run';
                        /** Format: uuid */
                        id: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'request';
                        /** Format: uuid */
                        id: string;
                      };
                }
              | {
                  /** @enum {string} */
                  status: 'skipped';
                  /** Format: uuid */
                  requestId: string;
                  blocker:
                    | {
                        /** @enum {string} */
                        kind: 'run';
                        /** Format: uuid */
                        id: string;
                      }
                    | {
                        /** @enum {string} */
                        kind: 'request';
                        /** Format: uuid */
                        id: string;
                      };
                }
              | null;
            withdrawn: boolean;
            replacedBy: string | null;
          }[];
          unread?: string;
        };
        alreadyRequested: boolean;
      }[];
    };
    RunRestartRefusalError: {
      error: string;
      refusal: components['schemas']['RunRestartRefusal'];
    };
    RunRestartRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_unreadable';
          message: string;
          runIds: string[];
        }
      | {
          /** @enum {string} */
          code: 'no_run';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'several_runs';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_terminal';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'sub_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'pr_head';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'source_unreadable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'source_missing';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_missing';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_start_user';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'refused';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          refusal?: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          };
        }
      | {
          /** @enum {string} */
          code: 'start_unreadable';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
        }
      | {
          /** @enum {string} */
          code: 'start_not_prepared';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          retry: {
            /** @enum {string} */
            by: 'this_server' | 'installed_version' | 'running_process' | 'nothing' | 'unknown';
            command: string;
            wakeWith?: string[];
            notBefore?: string;
          };
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunRestartInput:
      | {
          run: string;
        }
      | {
          /** @description With item: the project the item is in, by id, name or key */
          project: string;
          /** @description Instead of run: the item whose run to act on */
          item: string;
        };
    RunStartResult: {
      receiptId: string;
      workflowName: string;
      /** @description The start's id, which its run has too; null for one an older version recorded */
      startId: string | null;
      /** @enum {string} */
      status: 'admitted' | 'queued' | 'pending';
      runId: string | null;
      start: {
        receiptId: string;
        /** @enum {string} */
        outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
        reason?: string;
        bindings: {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          bindingId: string;
          hostId: string | null;
          workflow: string | null;
          /** @enum {string} */
          status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
          error: string | null;
          retry: {
            attempts: number;
            at: string;
          } | null;
          retryable: boolean;
          refusal: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          } | null;
          disposition:
            | {
                /** @enum {string} */
                status: 'admitted';
                /** Format: uuid */
                requestId: string;
                /** Format: uuid */
                runId: string;
              }
            | {
                /** @enum {string} */
                status: 'queued';
                /** Format: uuid */
                requestId: string;
                blocker:
                  | {
                      /** @enum {string} */
                      kind: 'run';
                      /** Format: uuid */
                      id: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'request';
                      /** Format: uuid */
                      id: string;
                    };
              }
            | {
                /** @enum {string} */
                status: 'skipped';
                /** Format: uuid */
                requestId: string;
                blocker:
                  | {
                      /** @enum {string} */
                      kind: 'run';
                      /** Format: uuid */
                      id: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'request';
                      /** Format: uuid */
                      id: string;
                    };
              }
            | null;
          withdrawn: boolean;
          replacedBy: string | null;
        }[];
        unread?: string;
      };
    };
    RunStartRefusalError: {
      error: string;
      refusal: components['schemas']['RunStartRefusal'];
    };
    RunStartRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_workflow';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
        }
      | {
          /** @enum {string} */
          code: 'missing_inputs';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          inputs: string[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'continuation_refused';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'refused';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          refusal?: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          };
        }
      | {
          /** @enum {string} */
          code: 'start_unreadable';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
        }
      | {
          /** @enum {string} */
          code: 'start_not_prepared';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          retry: {
            /** @enum {string} */
            by: 'this_server' | 'installed_version' | 'running_process' | 'nothing' | 'unknown';
            command: string;
            wakeWith?: string[];
            notBefore?: string;
          };
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunStartInput: {
      workflow: string;
      project: string;
      item?: string;
      message?: string;
      inputs?: {
        [key: string]: unknown;
      };
      config?: {
        [key: string]: unknown;
      };
      configFromRun?: string;
      model?: {
        [key: string]: string;
      };
      branch?: string;
      from?: string;
      base?: string;
      noWorktree?: boolean;
      container?: boolean;
      adopt?: string;
      supersedes?: string;
      conversation?: string;
      pullRequest?: {
        repo: {
          host: string;
          path: string;
          /** @enum {boolean} */
          hostClaim?: true;
          claimHost?: string;
        };
        number: number;
      };
    };
    RunEndTurnResult: {
      runs: {
        runId: string;
        workflowName: string;
        nodes: string[];
      }[];
    };
    RunEndTurnRefusalError: {
      error: string;
      refusal: components['schemas']['RunEndTurnRefusal'];
    };
    RunEndTurnRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_unreadable';
          message: string;
          runIds: string[];
        }
      | {
          /** @enum {string} */
          code: 'no_run';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'several_runs';
          message: string;
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_running';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'nothing_stalled';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unreadable_attention';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'stalls_changed';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunEndTurnInput:
      | {
          run: string;
          /** @description The stalls the request confirms, as attention lists them; refused when they changed since */
          stalls?: {
            streamId: string;
            toolCallId: string;
            /** Format: date-time */
            raisedAt: string;
          }[];
        }
      | {
          /** @description With item: the project the item is in, by id, name or key */
          project: string;
          /** @description Instead of run: the item whose run to act on */
          item: string;
          /** @description The stalls the request confirms, as attention lists them; refused when they changed since */
          stalls?: {
            streamId: string;
            toolCallId: string;
            /** Format: date-time */
            raisedAt: string;
          }[];
        };
    RunReleaseContainerResult: {
      runId: string;
      envId: string;
    };
    RunReleaseContainerRefusalError: {
      error: string;
      refusal: components['schemas']['RunReleaseContainerRefusal'];
    };
    RunReleaseContainerRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_ended';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_container';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_leaked';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_released';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunReleaseContainerInput: {
      run: string;
    };
    RunEndProcessesResult: {
      runId: string;
      processes: {
        pid: number;
        /** @enum {string} */
        outcome: 'ended' | 'already_gone' | 'changed' | 'still_running';
        detail?: string;
      }[];
    };
    RunEndProcessesRefusalError: {
      error: string;
      refusal: components['schemas']['RunEndProcessesRefusal'];
    };
    RunEndProcessesRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_ended';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'none_listed';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_listed';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unreadable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunEndProcessesInput: {
      run: string;
      /** @description Only these processes, by the ids attention lists; all of them when left out */
      processes?: string[];
    };
    RunGetResult: components['schemas']['RunDocument'] | components['schemas']['WaitingStart'];
    RunDocument: {
      id: string;
      workflow: string;
      pack: {
        key: string;
        workflow: string;
      } | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      outcome: string | null;
      /** Format: date-time */
      startedAt: string;
      /** Format: date-time */
      completedAt: string | null;
      cancelledByNode: {
        nodeId: string;
        reason: string;
      } | null;
      project: {
        id: string;
        name: string;
        key: string | null;
      } | null;
      item: {
        project: string;
        key: string;
        title: string | null;
        /** @description The item's current pull request, as Archon recorded it; a later run on the item may have opened it. `number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: the forge was not asked. Null when no pull request is recorded for the item. */
        pullRequest: {
          url: string;
          number: number | null;
          merged: boolean;
        } | null;
      } | null;
      parentRunId: string | null;
      /** Format: date-time */
      lastActivityAt: string | null;
      activeNodes: string[];
      queuedNodes: {
        nodeId: string;
        provider: string;
      }[];
      origin: {
        bindingId: string;
        cause:
          | {
              /** @enum {string} */
              kind: 'run_ended';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_failed';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'asks_settled';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_fired';
              runId: string;
              node: string | null;
            }
          | {
              /** @enum {string} */
              kind: 'restart';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'operator_start';
            }
          | {
              /** @enum {string} */
              kind: 'timer';
              receiptId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'receipt';
              receiptId: string;
              sourceInstanceId: string;
            }
          | null;
        text: string;
      } | null;
      subject: string | null;
      /** @enum {string|null} */
      owner: 'reachable' | 'unreachable' | 'unknown' | null;
      /** @description What the run spent, with what each figure covers. Until the run ends it adds up what its nodes recorded so far, where runList gives the total stored on the run */
      spend: {
        usd: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
        coverage: {
          usd: {
            /** @enum {string} */
            state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
            recordedNodes: number;
            expectedNodes: number | null;
            gaps: {
              path?: string;
              /** @enum {string} */
              reason:
                | 'unsupported'
                | 'not_reported'
                | 'unknown'
                | 'not_applicable'
                | 'invalid'
                | 'incomplete'
                | 'run_not_ended'
                | 'history_unavailable'
                | 'history_absent'
                | 'record_unreadable'
                | 'measurement_source_absent'
                | 'node_kind_unavailable'
                | 'unfinished_execution'
                | 'total_unavailable'
                | 'total_invalid'
                | 'total_mismatch'
                | 'scope_unattributed'
                | 'child_unavailable'
                | 'child_usage_mismatch'
                | 'child_cycle'
                | 'partial_measurement';
              runId?: string;
            }[];
          };
          inputTokens: {
            /** @enum {string} */
            state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
            recordedNodes: number;
            expectedNodes: number | null;
            gaps: {
              path?: string;
              /** @enum {string} */
              reason:
                | 'unsupported'
                | 'not_reported'
                | 'unknown'
                | 'not_applicable'
                | 'invalid'
                | 'incomplete'
                | 'run_not_ended'
                | 'history_unavailable'
                | 'history_absent'
                | 'record_unreadable'
                | 'measurement_source_absent'
                | 'node_kind_unavailable'
                | 'unfinished_execution'
                | 'total_unavailable'
                | 'total_invalid'
                | 'total_mismatch'
                | 'scope_unattributed'
                | 'child_unavailable'
                | 'child_usage_mismatch'
                | 'child_cycle'
                | 'partial_measurement';
              runId?: string;
            }[];
          };
          outputTokens: {
            /** @enum {string} */
            state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
            recordedNodes: number;
            expectedNodes: number | null;
            gaps: {
              path?: string;
              /** @enum {string} */
              reason:
                | 'unsupported'
                | 'not_reported'
                | 'unknown'
                | 'not_applicable'
                | 'invalid'
                | 'incomplete'
                | 'run_not_ended'
                | 'history_unavailable'
                | 'history_absent'
                | 'record_unreadable'
                | 'measurement_source_absent'
                | 'node_kind_unavailable'
                | 'unfinished_execution'
                | 'total_unavailable'
                | 'total_invalid'
                | 'total_mismatch'
                | 'scope_unattributed'
                | 'child_unavailable'
                | 'child_usage_mismatch'
                | 'child_cycle'
                | 'partial_measurement';
              runId?: string;
            }[];
          };
        };
      };
      operatorPause: {
        /** @enum {string} */
        state: 'requested' | 'paused';
        requested: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        /** Format: date-time */
        pausedAt: string | null;
      } | null;
      stopRequested: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      } | null;
      /** @enum {string} */
      kind: 'run';
      message: string;
      inputs: {
        [key: string]: string;
      };
      requestedBy: {
        runId: string;
        nodePath: string | null;
      } | null;
      reason: string[];
      error: string | null;
      firstFailedNode: string | null;
      /** @description What a failed run that cannot be resumed says of itself: `lines` give the reason and the way on, in the words attention uses, for an operator to read. `restartable` is true when the way on is a restart from the run's record (`runRestart`). Null for a run that did not fail or can be resumed */
      refusedResume: {
        lines: string[];
        restartable: boolean;
      } | null;
      result:
        | {
            /** @enum {string} */
            kind: 'result';
            value: unknown;
          }
        | {
            /** @enum {string} */
            kind: 'none';
            reason: string;
          };
      resultCommit: string | null;
      nodes: {
        nodeId: string;
        /** @enum {string} */
        state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
        error?: string;
        /** @enum {string} */
        failureKind?:
          | 'fatal'
          | 'transient'
          | 'unknown'
          | 'rate_limited'
          | 'overloaded'
          | 'timeout'
          | 'exec_failed'
          | 'output_contract'
          | 'schema_unmet'
          | 'max_iterations'
          | 'child_failed'
          | 'cancelled'
          | 'config'
          | 'outcome_unknown';
        /** @enum {string} */
        reason?:
          | 'prior_success'
          | 'when_condition'
          | 'when_condition_parse_error'
          | 'trigger_rule'
          | 'timeout';
        cause?:
          | {
              /** @enum {string} */
              kind: 'condition';
              expr: string;
              boundary?: {
                includeId: string;
                workflow: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'condition_parse_error';
              expr: string;
              boundary?: {
                includeId: string;
                workflow: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'timeout';
              boundary?: {
                includeId: string;
                workflow: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'upstream_failed';
              origin: string;
              boundary?: {
                includeId: string;
                workflow: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'upstream_skipped';
              origin: string;
              boundary?: {
                includeId: string;
                workflow: string;
              };
            };
        fanOutOutcome?: {
          tally: {
            total: number;
            completed: number;
            failed: number;
            not_started: number;
            cancelled_by_engine: number;
            cancelled_by_workflow: number;
            cancelled_out_of_band: number;
            cancelled_unattributed: number;
          };
          slots: (
            | {
                index: number;
                /** @enum {string} */
                outcome: 'completed';
                child_run_id: string;
              }
            | {
                index: number;
                /** @enum {string} */
                outcome: 'failed';
                child_run_id: string;
                error?: string;
              }
            | {
                index: number;
                /** @enum {string} */
                outcome: 'not_started';
                error: string;
              }
            | {
                index: number;
                /** @enum {string} */
                outcome:
                  | 'cancelled_by_engine'
                  | 'cancelled_by_workflow'
                  | 'cancelled_out_of_band'
                  | 'cancelled_unattributed';
                child_run_id: string;
                /** @enum {string} */
                cancel_reason?:
                  | 'approval_rejected'
                  | 'operator'
                  | 'halt_node'
                  | 'precondition_failed'
                  | 'conversation_reset'
                  | 'fan_out';
                error?: string;
              }
          )[];
        };
        startedAt?: string;
        durationMs?: number;
        output?: string;
        outputTruncated?: boolean;
        exitCode?: number;
        blockedOnChildRunId?: string;
        execution?: {
          runId: string;
          path: string;
          node:
            | {
                id: string;
                /** @enum {string} */
                kind: 'agent';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
                source:
                  | {
                      /** @enum {string} */
                      kind: 'inline';
                    }
                  | {
                      /** @enum {string} */
                      kind: 'command';
                      name: string;
                    };
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'exec';
                /** @enum {string} */
                runtime: 'sh' | 'bun' | 'uv';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'loop';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
                command?: string;
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'loop_group';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'gate';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'halt';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'wait';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'workflow';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
                /** @enum {boolean} */
                fanOut?: true;
              }
            | {
                id: string;
                /** @enum {string} */
                kind: 'compose_fan_out';
                composed?: {
                  nodeId: string;
                  workflow: string;
                  includes: string[];
                };
              }
            | {
                /** @enum {string} */
                kind: 'compose_fan_out_instance';
                id: string;
              };
          invocation: {
            id: string;
            /** Format: date-time */
            startedAt: string;
            loopPath: {
              groupId: string;
              iteration: number;
            }[];
            fanOutPath?: {
              scope: string;
              identity: string;
            }[];
            checkoutStart?:
              | {
                  /** @enum {string} */
                  kind: 'git';
                  /** Format: date-time */
                  sampledAt: string;
                  commit: string | null;
                  tree: string | null;
                  worktree:
                    | {
                        /** @enum {string} */
                        status: 'clean';
                      }
                    | {
                        /** @enum {string} */
                        status: 'dirty';
                        /** @enum {string} */
                        content: 'complete' | 'incomplete';
                        staged: number;
                        unstaged: number;
                        untracked: number;
                        manifest: {
                          pointer: {
                            /** @enum {string} */
                            type: 'archon_artifact';
                            run_id: string;
                            path: string;
                          };
                          sha256: string;
                          entries: number;
                        };
                      };
                  cutFromCommit?: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'not_git';
                  /** Format: date-time */
                  sampledAt: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'unavailable';
                  /** Format: date-time */
                  sampledAt: string;
                  /** @enum {string} */
                  reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
                };
          };
          attempt: {
            id: string;
            /** Format: date-time */
            startedAt: string;
            checkoutStart?:
              | {
                  /** @enum {string} */
                  kind: 'git';
                  /** Format: date-time */
                  sampledAt: string;
                  commit: string | null;
                  tree: string | null;
                  worktree:
                    | {
                        /** @enum {string} */
                        status: 'clean';
                      }
                    | {
                        /** @enum {string} */
                        status: 'dirty';
                        /** @enum {string} */
                        content: 'complete' | 'incomplete';
                        staged: number;
                        unstaged: number;
                        untracked: number;
                        manifest: {
                          pointer: {
                            /** @enum {string} */
                            type: 'archon_artifact';
                            run_id: string;
                            path: string;
                          };
                          sha256: string;
                          entries: number;
                        };
                      };
                  cutFromCommit?: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'not_git';
                  /** Format: date-time */
                  sampledAt: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'unavailable';
                  /** Format: date-time */
                  sampledAt: string;
                  /** @enum {string} */
                  reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
                };
          };
          binding: {
            provider?: string;
            credential?:
              | {
                  vendor: string;
                  /** @enum {string} */
                  source: 'archon';
                  name: string;
                }
              | {
                  vendor: string;
                  /** @enum {string} */
                  source: 'native';
                };
            model?: {
              requested?: string;
              resolved:
                | {
                    /** @enum {string} */
                    source: 'provider';
                    value: string;
                  }
                | {
                    /** @enum {string} */
                    source: 'unavailable';
                    /** @enum {string} */
                    reason:
                      | 'unsupported'
                      | 'not_reported'
                      | 'unknown'
                      | 'not_applicable'
                      | 'invalid'
                      | 'incomplete';
                  };
            };
            /** @enum {string} */
            tier?: 'small' | 'medium' | 'large';
            /** @enum {string} */
            effort?:
              | 'minimal'
              | 'low'
              | 'medium'
              | 'high'
              | 'xhigh'
              | 'max'
              | 'ultra'
              | 'persistent';
            sessionPreview?: string;
            /** @enum {string} */
            sessionOrigin?: 'fresh' | 'resumed' | 'resume-failed-cold';
          };
          timing: {
            /** Format: date-time */
            startedAt: string;
            durationMs?: number;
          };
          spend: {
            tokens:
              | {
                  /** @enum {string} */
                  source: 'provider';
                  value: {
                    input: number;
                    output: number;
                    cacheRead?: number;
                    cacheWrite?: number;
                    /** @enum {boolean} */
                    cachePartial?: true;
                    total?: number;
                    cost?: number;
                    calls?: {
                      responseId?: string;
                      provider?: string;
                      model?: string;
                      input: number;
                      output: number;
                      cacheRead?: number;
                      cacheWrite?: number;
                    }[];
                    /** @enum {boolean} */
                    callsPartial?: true;
                  };
                }
              | {
                  /** @enum {string} */
                  source: 'unavailable';
                  /** @enum {string} */
                  reason:
                    | 'unsupported'
                    | 'not_reported'
                    | 'unknown'
                    | 'not_applicable'
                    | 'invalid'
                    | 'incomplete';
                };
            costUsd:
              | {
                  /** @enum {string} */
                  source: 'provider';
                  value: number;
                  /** @enum {boolean} */
                  partial?: true;
                }
              | {
                  /** @enum {string} */
                  source: 'unavailable';
                  /** @enum {string} */
                  reason:
                    | 'unsupported'
                    | 'not_reported'
                    | 'unknown'
                    | 'not_applicable'
                    | 'invalid'
                    | 'incomplete';
                };
            stopReason:
              | {
                  /** @enum {string} */
                  source: 'provider';
                  value: string;
                }
              | {
                  /** @enum {string} */
                  source: 'unavailable';
                  /** @enum {string} */
                  reason:
                    | 'unsupported'
                    | 'not_reported'
                    | 'unknown'
                    | 'not_applicable'
                    | 'invalid'
                    | 'incomplete';
                };
            numTurns:
              | {
                  /** @enum {string} */
                  source: 'provider';
                  value: number;
                }
              | {
                  /** @enum {string} */
                  source: 'unavailable';
                  /** @enum {string} */
                  reason:
                    | 'unsupported'
                    | 'not_reported'
                    | 'unknown'
                    | 'not_applicable'
                    | 'invalid'
                    | 'incomplete';
                };
          };
          /** @enum {string} */
          accounting: 'node' | 'aggregate' | 'instance' | 'amendment';
          lifecycle:
            | {
                /** @enum {string} */
                status: 'started';
              }
            | {
                /** @enum {string} */
                status: 'completed';
              }
            | {
                /** @enum {string} */
                status: 'failed';
                error: string;
                /** @enum {boolean} */
                retryable?: false;
                /** @enum {string} */
                failureKind?:
                  | 'fatal'
                  | 'transient'
                  | 'unknown'
                  | 'rate_limited'
                  | 'overloaded'
                  | 'timeout'
                  | 'exec_failed'
                  | 'output_contract'
                  | 'schema_unmet'
                  | 'max_iterations'
                  | 'child_failed'
                  | 'cancelled'
                  | 'config'
                  | 'outcome_unknown';
                providerFailure?: {
                  /** @enum {string} */
                  class:
                    | 'auth'
                    | 'quota_exhausted'
                    | 'budget_exceeded'
                    | 'misconfigured'
                    | 'rate_limited'
                    | 'overloaded'
                    | 'transient'
                    | 'schema_unmet'
                    | 'unknown';
                  retryAfterMs?: number;
                  /** Format: date-time */
                  resetAt?: string;
                  evidence: string;
                };
                failureProvider?: string;
                failureCredential?:
                  | {
                      vendor: string;
                      /** @enum {string} */
                      source: 'archon';
                      name: string;
                    }
                  | {
                      vendor: string;
                      /** @enum {string} */
                      source: 'native';
                    };
                exitCode?: number;
              }
            | {
                /** @enum {string} */
                status: 'skipped';
                /** @enum {string} */
                reason:
                  | 'prior_success'
                  | 'when_condition'
                  | 'when_condition_parse_error'
                  | 'trigger_rule'
                  | 'timeout';
                cause:
                  | {
                      /** @enum {string} */
                      kind: 'condition';
                      expr: string;
                      boundary?: {
                        includeId: string;
                        workflow: string;
                      };
                    }
                  | {
                      /** @enum {string} */
                      kind: 'condition_parse_error';
                      expr: string;
                      boundary?: {
                        includeId: string;
                        workflow: string;
                      };
                    }
                  | {
                      /** @enum {string} */
                      kind: 'timeout';
                      boundary?: {
                        includeId: string;
                        workflow: string;
                      };
                    }
                  | {
                      /** @enum {string} */
                      kind: 'upstream_failed';
                      origin: string;
                      boundary?: {
                        includeId: string;
                        workflow: string;
                      };
                    }
                  | {
                      /** @enum {string} */
                      kind: 'upstream_skipped';
                      origin: string;
                      boundary?: {
                        includeId: string;
                        workflow: string;
                      };
                    };
              }
            | {
                /** @enum {string} */
                status: 'suspended';
                point:
                  | 'approval'
                  | 'interactive_loop'
                  | 'writeback'
                  | 'child_workflow'
                  | 'fan_out'
                  | 'iteration'
                  | 'wait';
                itemsLeft?: number[];
              };
        };
        sessionIds?: string[];
      }[];
      loopRounds: {
        path: {
          groupId: string;
          iteration: number;
        }[];
        nodes: {
          nodeId: string;
          /** @enum {string} */
          state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
          error?: string;
          /** @enum {string} */
          failureKind?:
            | 'fatal'
            | 'transient'
            | 'unknown'
            | 'rate_limited'
            | 'overloaded'
            | 'timeout'
            | 'exec_failed'
            | 'output_contract'
            | 'schema_unmet'
            | 'max_iterations'
            | 'child_failed'
            | 'cancelled'
            | 'config'
            | 'outcome_unknown';
          /** @enum {string} */
          reason?:
            | 'prior_success'
            | 'when_condition'
            | 'when_condition_parse_error'
            | 'trigger_rule'
            | 'timeout';
          cause?:
            | {
                /** @enum {string} */
                kind: 'condition';
                expr: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'condition_parse_error';
                expr: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'timeout';
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'upstream_failed';
                origin: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'upstream_skipped';
                origin: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              };
          fanOutOutcome?: {
            tally: {
              total: number;
              completed: number;
              failed: number;
              not_started: number;
              cancelled_by_engine: number;
              cancelled_by_workflow: number;
              cancelled_out_of_band: number;
              cancelled_unattributed: number;
            };
            slots: (
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'completed';
                  child_run_id: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'failed';
                  child_run_id: string;
                  error?: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'not_started';
                  error: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome:
                    | 'cancelled_by_engine'
                    | 'cancelled_by_workflow'
                    | 'cancelled_out_of_band'
                    | 'cancelled_unattributed';
                  child_run_id: string;
                  /** @enum {string} */
                  cancel_reason?:
                    | 'approval_rejected'
                    | 'operator'
                    | 'halt_node'
                    | 'precondition_failed'
                    | 'conversation_reset'
                    | 'fan_out';
                  error?: string;
                }
            )[];
          };
          startedAt?: string;
          durationMs?: number;
          output?: string;
          outputTruncated?: boolean;
          structuredOutput?: unknown;
        }[];
      }[];
      /** @description What the run itself needs, as attention lists it. Empty for a run that has ended: what its failure still needs is an entry of its own in attentionFeed */
      attentionItems: components['schemas']['AttentionQueueItem'][] | null;
      waits: {
        on:
          | {
              /** @enum {string} */
              kind: 'question';
              node: string;
              /** Format: date-time */
              since: string;
              /** Format: date-time */
              deadline: string | null;
              /** Format: date-time */
              answeredAt: string | null;
            }
          | {
              /** @enum {string} */
              kind: 'usage_limit';
              node: string;
              /** Format: date-time */
              since: string;
              /** Format: date-time */
              until: string;
            }
          | {
              /** @enum {string} */
              kind: 'event';
              node: string;
              /** Format: date-time */
              since: string;
              event: string;
              /** Format: date-time */
              until: string;
              /** Format: date-time */
              signaledAt: string | null;
            }
          | {
              /** @enum {string} */
              kind: 'time';
              node: string;
              /** Format: date-time */
              since: string;
              /** Format: date-time */
              until: string;
            }
          | {
              /** @enum {string} */
              kind: 'sub_runs';
              node: string;
              /** Format: date-time */
              since: string;
              runIds: string[];
              unspawnedItems: number;
            }
          | null;
        ref: string | null;
        capacity: {
          since: string;
          slot: {
            resource: string;
            limit: number;
            /** @enum {string} */
            source: 'install_config' | 'start';
            holders: {
              runId: string;
              workflowName: string | null;
            }[];
            waiters: {
              runId: string;
              workflowName: string | null;
              since: string;
            }[];
            queued: {
              requestId: string;
              hostId: string;
              workflowName: string | null;
            }[];
          };
          ahead: {
            runId: string;
            workflowName: string | null;
            since: string;
          } | null;
          runHolds: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          }[];
        } | null;
        resume: {
          /** Format: date-time */
          resumeAt: string;
          /** Format: date-time */
          deadlineAt: string;
          attempt: number;
          maxAttempts: number;
        } | null;
      };
      links: {
        continues: string | null;
        continuedBy: string[] | null;
        /** @description Every run this one started directly, finished or not, oldest first. What a sub-run started itself is in its own document */
        subRuns: components['schemas']['SubRun'][] | null;
      };
      checkout: {
        path: string | null;
        exists: boolean;
        branch: string | null;
        baseline:
          | {
              /** @enum {string} */
              kind: 'git';
              /** Format: date-time */
              sampledAt: string;
              commit: string | null;
              tree: string | null;
              worktree:
                | {
                    /** @enum {string} */
                    status: 'clean';
                  }
                | {
                    /** @enum {string} */
                    status: 'dirty';
                    /** @enum {string} */
                    content: 'complete' | 'incomplete';
                    staged: number;
                    unstaged: number;
                    untracked: number;
                    manifest: {
                      pointer: {
                        /** @enum {string} */
                        type: 'archon_artifact';
                        run_id: string;
                        path: string;
                      };
                      sha256: string;
                      entries: number;
                    };
                  };
              cutFromCommit?: string;
            }
          | {
              /** @enum {string} */
              kind: 'not_git';
              /** Format: date-time */
              sampledAt: string;
            }
          | {
              /** @enum {string} */
              kind: 'unavailable';
              /** Format: date-time */
              sampledAt: string;
              /** @enum {string} */
              reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
            }
          | null;
        from: string | null;
        copy: boolean;
        left:
          | {
              runId: string;
              branch: string;
              commit: string;
            }
          | {
              refused: string;
            }
          | null;
      };
      notices: {
        text: string;
        labels: {
          [key: string]: string;
        };
        node: string | null;
        at: string;
      }[];
      ignoredKeys: string[];
      /** @description Only when throughput was asked for */
      throughput?: {
        runId: string;
        nodes: (
          | {
              exclusion: unknown;
              outputTokens: number;
              durationMs: number;
              effectiveTokensPerSecond: number;
              path: string;
              invocation: {
                id: string;
                /** Format: date-time */
                startedAt: string;
                loopPath: {
                  groupId: string;
                  iteration: number;
                }[];
                fanOutPath?: {
                  scope: string;
                  identity: string;
                }[];
                checkoutStart?:
                  | {
                      /** @enum {string} */
                      kind: 'git';
                      /** Format: date-time */
                      sampledAt: string;
                      commit: string | null;
                      tree: string | null;
                      worktree:
                        | {
                            /** @enum {string} */
                            status: 'clean';
                          }
                        | {
                            /** @enum {string} */
                            status: 'dirty';
                            /** @enum {string} */
                            content: 'complete' | 'incomplete';
                            staged: number;
                            unstaged: number;
                            untracked: number;
                            manifest: {
                              pointer: {
                                /** @enum {string} */
                                type: 'archon_artifact';
                                run_id: string;
                                path: string;
                              };
                              sha256: string;
                              entries: number;
                            };
                          };
                      cutFromCommit?: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'not_git';
                      /** Format: date-time */
                      sampledAt: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'unavailable';
                      /** Format: date-time */
                      sampledAt: string;
                      /** @enum {string} */
                      reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
                    };
              } | null;
              attempt: {
                id: string;
                /** Format: date-time */
                startedAt: string;
                checkoutStart?:
                  | {
                      /** @enum {string} */
                      kind: 'git';
                      /** Format: date-time */
                      sampledAt: string;
                      commit: string | null;
                      tree: string | null;
                      worktree:
                        | {
                            /** @enum {string} */
                            status: 'clean';
                          }
                        | {
                            /** @enum {string} */
                            status: 'dirty';
                            /** @enum {string} */
                            content: 'complete' | 'incomplete';
                            staged: number;
                            unstaged: number;
                            untracked: number;
                            manifest: {
                              pointer: {
                                /** @enum {string} */
                                type: 'archon_artifact';
                                run_id: string;
                                path: string;
                              };
                              sha256: string;
                              entries: number;
                            };
                          };
                      cutFromCommit?: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'not_git';
                      /** Format: date-time */
                      sampledAt: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'unavailable';
                      /** Format: date-time */
                      sampledAt: string;
                      /** @enum {string} */
                      reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
                    };
              } | null;
              provider: string | null;
              requestedModel: string | null;
            }
          | {
              /** @enum {string} */
              exclusion: 'tokens' | 'duration' | 'loop';
              effectiveTokensPerSecond: unknown;
              path: string;
              invocation: {
                id: string;
                /** Format: date-time */
                startedAt: string;
                loopPath: {
                  groupId: string;
                  iteration: number;
                }[];
                fanOutPath?: {
                  scope: string;
                  identity: string;
                }[];
                checkoutStart?:
                  | {
                      /** @enum {string} */
                      kind: 'git';
                      /** Format: date-time */
                      sampledAt: string;
                      commit: string | null;
                      tree: string | null;
                      worktree:
                        | {
                            /** @enum {string} */
                            status: 'clean';
                          }
                        | {
                            /** @enum {string} */
                            status: 'dirty';
                            /** @enum {string} */
                            content: 'complete' | 'incomplete';
                            staged: number;
                            unstaged: number;
                            untracked: number;
                            manifest: {
                              pointer: {
                                /** @enum {string} */
                                type: 'archon_artifact';
                                run_id: string;
                                path: string;
                              };
                              sha256: string;
                              entries: number;
                            };
                          };
                      cutFromCommit?: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'not_git';
                      /** Format: date-time */
                      sampledAt: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'unavailable';
                      /** Format: date-time */
                      sampledAt: string;
                      /** @enum {string} */
                      reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
                    };
              } | null;
              attempt: {
                id: string;
                /** Format: date-time */
                startedAt: string;
                checkoutStart?:
                  | {
                      /** @enum {string} */
                      kind: 'git';
                      /** Format: date-time */
                      sampledAt: string;
                      commit: string | null;
                      tree: string | null;
                      worktree:
                        | {
                            /** @enum {string} */
                            status: 'clean';
                          }
                        | {
                            /** @enum {string} */
                            status: 'dirty';
                            /** @enum {string} */
                            content: 'complete' | 'incomplete';
                            staged: number;
                            unstaged: number;
                            untracked: number;
                            manifest: {
                              pointer: {
                                /** @enum {string} */
                                type: 'archon_artifact';
                                run_id: string;
                                path: string;
                              };
                              sha256: string;
                              entries: number;
                            };
                          };
                      cutFromCommit?: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'not_git';
                      /** Format: date-time */
                      sampledAt: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'unavailable';
                      /** Format: date-time */
                      sampledAt: string;
                      /** @enum {string} */
                      reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
                    };
              } | null;
              provider: string | null;
              requestedModel: string | null;
            }
        )[];
        summary: {
          outputTokens: number;
          durationMs: number;
          measuredExecutions: number;
          nodesWithoutTokenData: number;
          nodesWithoutDuration: number;
          loopNodesNotMeasured: number;
          effectiveTokensPerSecond: number | null;
        };
      };
      /** @description The fields that could not be read: each is null here, whatever it would say */
      unread: (
        | 'refusedResume'
        | 'attentionItems'
        | 'requestedBy'
        | 'links.continuedBy'
        | 'links.subRuns'
        | 'checkout.branch'
        | 'waits.capacity'
      )[];
    };
    SubRun: {
      id: string;
      workflow: string;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      /** @description The step of the parent that started it, as the parent's `nodes` name it; null when it was not recorded */
      nodeId: string | null;
      /** @description Its zero-based position in the step's fan-out, as `fanOutOutcome` counts them; null for a step that starts one sub-run */
      index: number | null;
    };
    WaitingStart:
      | {
          /** @enum {string} */
          kind: 'start';
          id: string;
          workflow: string | null;
          project: {
            id: string;
            name: string;
            key: string | null;
          } | null;
          hostId: string | null;
          /** @enum {string} */
          status: 'queued';
          resource: string;
          slot: {
            resource: string;
            limit: number;
            /** @enum {string} */
            source: 'install_config' | 'start';
            holders: {
              runId: string;
              workflowName: string | null;
            }[];
            waiters: {
              runId: string;
              workflowName: string | null;
              since: string;
            }[];
            queued: {
              requestId: string;
              hostId: string;
              workflowName: string | null;
            }[];
          } | null;
          blocker: {
            /** @enum {string} */
            kind: 'run' | 'request';
            id: string;
            /** @enum {string|null} */
            runStatus:
              | 'pending'
              | 'running'
              | 'completed'
              | 'failed'
              | 'cancelled'
              | 'paused'
              | null;
          } | null;
          holds: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          }[];
          runHolds: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          }[];
          usageLimit: {
            provider: string;
            resetAt: string;
            runId: string;
          } | null;
        }
      | {
          /** @enum {string} */
          kind: 'start';
          id: string;
          workflow: string | null;
          project: {
            id: string;
            name: string;
            key: string | null;
          } | null;
          hostId: string | null;
          /** @enum {string} */
          status: 'pending';
          receiptId: string;
          bindingId: string;
          preparing: boolean;
          problem: string | null;
          retry: {
            attempts: number;
            at: string;
          } | null;
        };
    RunGetRefusalError: {
      error: string;
      refusal: components['schemas']['RunGetRefusal'];
    };
    RunGetRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_run';
          message: string;
          start?: {
            status: string;
            receiptId: string | null;
          };
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunGetInput: {
      /** @description The full id of the run, or of a start that has no run yet; never a prefix */
      run: string;
      /** @description Add each node's output, timing, execution and provider sessions */
      verbose?: boolean;
      /** @description Add the effective output tokens per second of each agent attempt */
      throughput?: boolean;
    };
    RunListResult: {
      project: {
        id: string;
        name: string;
        key: string | null;
      } | null;
      runs: components['schemas']['RunSummary'][];
      total: number;
      counts: {
        all: number;
        pending: number;
        running: number;
        completed: number;
        failed: number;
        cancelled: number;
        paused: number;
      };
      next: string | null;
      degraded: {
        /** @enum {string} */
        type: 'degraded';
        /** @enum {string} */
        reason: 'run_unreadable';
        runId?: string;
      }[];
    };
    RunSummary: {
      id: string;
      workflow: string;
      pack: {
        key: string;
        workflow: string;
      } | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      outcome: string | null;
      /** Format: date-time */
      startedAt: string;
      /** Format: date-time */
      completedAt: string | null;
      cancelledByNode: {
        nodeId: string;
        reason: string;
      } | null;
      project: {
        id: string;
        name: string;
        key: string | null;
      } | null;
      item: {
        project: string;
        key: string;
        title: string | null;
        /** @description The item's current pull request, as Archon recorded it; a later run on the item may have opened it. `number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: the forge was not asked. Null when no pull request is recorded for the item. */
        pullRequest: {
          url: string;
          number: number | null;
          merged: boolean;
        } | null;
      } | null;
      parentRunId: string | null;
      /** Format: date-time */
      lastActivityAt: string | null;
      activeNodes: string[];
      queuedNodes: {
        nodeId: string;
        provider: string;
      }[];
      origin: {
        bindingId: string;
        cause:
          | {
              /** @enum {string} */
              kind: 'run_ended';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_failed';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'asks_settled';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_fired';
              runId: string;
              node: string | null;
            }
          | {
              /** @enum {string} */
              kind: 'restart';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'operator_start';
            }
          | {
              /** @enum {string} */
              kind: 'timer';
              receiptId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'receipt';
              receiptId: string;
              sourceInstanceId: string;
            }
          | null;
        text: string;
      } | null;
      subject: string | null;
      /** @enum {string|null} */
      owner: 'reachable' | 'unreachable' | 'unknown' | null;
      spend: {
        usd: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
      };
      operatorPause: {
        /** @enum {string} */
        state: 'requested' | 'paused';
        requested: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        /** Format: date-time */
        pausedAt: string | null;
      } | null;
      stopRequested: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      } | null;
    };
    RunListRefusalError: {
      error: string;
      refusal: components['schemas']['RunListRefusal'];
    };
    RunListRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunListInput: {
      /** @description One project, by id, name or key; without it, the whole install */
      project?: string;
      /**
       * @description The whole install
       * @enum {boolean}
       */
      all?: true;
      /** @description Only the runs in one of these statuses; without it, every status. A run that has not ended is pending, running, paused */
      status?: ('pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused')[];
      /**
       * @description Only the failed runs nobody took over: no other run adopted or superseded them, and their item was not ended
       * @enum {boolean}
       */
      open?: true;
      /** @description How many runs to list, newest start first (default 20, at most 500); total counts every match */
      limit?: number;
      /** @description next of the page before, with the same project, status and open */
      after?: string;
    };
    RunListEndedResult: {
      /** Format: date-time */
      since: string;
      ending:
        | {
            /** @enum {string} */
            kind: 'failed';
          }
        | {
            /** @enum {string} */
            kind: 'named';
            outcome: string;
          };
      runs: components['schemas']['EndedRun'][];
      total: number;
      namedOutcomes: {
        outcome: string;
        runs: number;
      }[];
      degraded: {
        /** @enum {string} */
        type: 'degraded';
        /** @enum {string} */
        reason: 'run_unreadable';
        runId?: string;
      }[];
      note?: string;
    };
    EndedRun: {
      id: string;
      workflow: string;
      pack: {
        key: string;
        workflow: string;
      } | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      outcome: string | null;
      /** Format: date-time */
      startedAt: string;
      /** Format: date-time */
      completedAt: string | null;
      cancelledByNode: {
        nodeId: string;
        reason: string;
      } | null;
      project: {
        id: string;
        name: string;
        key: string | null;
      } | null;
      item: {
        key: string;
        title: string | null;
        /** @description The item's current pull request, as Archon recorded it; a later run on the item may have opened it. `number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: the forge was not asked. Null when no pull request is recorded for the item. */
        pullRequest: {
          url: string;
          number: number | null;
          merged: boolean;
        } | null;
      } | null;
      parentRunId: string | null;
      reason?: string[];
    };
    RunListEndedRefusalError: {
      error: string;
      refusal: components['schemas']['RunListEndedRefusal'];
    };
    RunListEndedRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RunListEndedInput:
      | {
          /** @description The runs that ended at or after this time, whenever they started: a duration back from now such as 40m, 24h, 7d or 2w, or an ISO date or time */
          since: string;
          /** @description One project, by id, name or key; without it, the whole install */
          project?: string;
          /**
           * @description The whole install
           * @enum {boolean}
           */
          all?: true;
          /** @description How many runs to list, newest end first (default 20); total counts every match */
          limit?: number;
          /**
           * @description The runs that failed: status failed, or completed with the boolean outcome failed
           * @enum {boolean}
           */
          failed: true;
        }
      | {
          /** @description The runs that ended at or after this time, whenever they started: a duration back from now such as 40m, 24h, 7d or 2w, or an ISO date or time */
          since: string;
          /** @description One project, by id, name or key; without it, the whole install */
          project?: string;
          /**
           * @description The whole install
           * @enum {boolean}
           */
          all?: true;
          /** @description How many runs to list, newest end first (default 20); total counts every match */
          limit?: number;
          /** @description The runs that completed with this named outcome, one their workflow declares; never the boolean succeeded or failed */
          outcome: string;
        };
    RunDeleteOldResult:
      | {
          days: number;
          /** @enum {boolean} */
          applied: false;
          runs: {
            id: string;
            codebaseId: string | null;
          }[];
          stateRevisions: number;
        }
      | {
          days: number;
          /** @enum {boolean} */
          applied: true;
          runs: {
            id: string;
            codebaseId: string | null;
          }[];
          files: {
            removedBytes: number;
            removedSourceEntries: number;
            failed: {
              path: string;
              error: string;
            }[];
            unlocated: string[];
          };
          stateRevisions: number;
        };
    RunDeleteOldRefusalError: {
      error: string;
      refusal: components['schemas']['RunDeleteOldRefusal'];
    };
    RunDeleteOldRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'removal_incomplete';
          message: string;
          result: {
            days: number;
            runs: {
              id: string;
              codebaseId: string | null;
            }[];
            files: {
              removedBytes: number;
              removedSourceEntries: number;
              failed: {
                path: string;
                error: string;
              }[];
              unlocated: string[];
            };
            stateRevisions?: number;
          };
        };
    RunDeleteOldInput: {
      /** @description Delete runs that ended more than this many days ago, and state revisions older than that (default: 7) */
      days?: number;
      /** @description Remove what is listed; without it, nothing is removed */
      yes?: boolean;
    };
    RunRemoveOrphanFilesResult:
      | {
          /** @enum {string} */
          openedStore: 'files' | 'sqlite' | 'postgresql';
          scan: {
            orphans: {
              path: string;
              bytes: number;
              project: string;
              /** @enum {string} */
              file: 'artifacts' | 'logs' | 'source';
              /** @enum {string} */
              kind: 'run' | 'source-entry';
            }[];
            linked: {
              path: string;
              linksTo: string;
            }[];
            deferred: {
              paths: {
                path: string;
                bytes: number;
                project: string;
                /** @enum {string} */
                file: 'artifacts' | 'logs' | 'source';
              }[];
              readyAt: string | null;
            };
            failed: {
              path: string;
              /** @enum {string} */
              file: 'artifacts' | 'logs' | 'source';
              error: string;
            }[];
          };
          /** @enum {boolean} */
          applied: false;
        }
      | {
          /** @enum {string} */
          openedStore: 'files' | 'sqlite' | 'postgresql';
          scan: {
            orphans: {
              path: string;
              bytes: number;
              project: string;
              /** @enum {string} */
              file: 'artifacts' | 'logs' | 'source';
              /** @enum {string} */
              kind: 'run' | 'source-entry';
            }[];
            linked: {
              path: string;
              linksTo: string;
            }[];
            deferred: {
              paths: {
                path: string;
                bytes: number;
                project: string;
                /** @enum {string} */
                file: 'artifacts' | 'logs' | 'source';
              }[];
              readyAt: string | null;
            };
            failed: {
              path: string;
              /** @enum {string} */
              file: 'artifacts' | 'logs' | 'source';
              error: string;
            }[];
          };
          /** @enum {boolean} */
          applied: true;
          removed: {
            removedBytes: number;
            removedSourceEntries: number;
            failed: {
              path: string;
              error: string;
            }[];
            unlocated: string[];
          };
        };
    RunRemoveOrphanFilesRefusalError: {
      error: string;
      refusal: components['schemas']['RunRemoveOrphanFilesRefusal'];
    };
    RunRemoveOrphanFilesRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'other_store_history';
          message: string;
          others: string;
        }
      | {
          /** @enum {string} */
          code: 'removal_incomplete';
          message: string;
          result: {
            /** @enum {string} */
            openedStore: 'files' | 'sqlite' | 'postgresql';
            scan: {
              orphans: {
                path: string;
                bytes: number;
                project: string;
                /** @enum {string} */
                file: 'artifacts' | 'logs' | 'source';
                /** @enum {string} */
                kind: 'run' | 'source-entry';
              }[];
              linked: {
                path: string;
                linksTo: string;
              }[];
              deferred: {
                paths: {
                  path: string;
                  bytes: number;
                  project: string;
                  /** @enum {string} */
                  file: 'artifacts' | 'logs' | 'source';
                }[];
                readyAt: string | null;
              };
              failed: {
                path: string;
                /** @enum {string} */
                file: 'artifacts' | 'logs' | 'source';
                error: string;
              }[];
            };
            removed: {
              removedBytes: number;
              removedSourceEntries: number;
              failed: {
                path: string;
                error: string;
              }[];
              unlocated: string[];
            };
          };
        };
    RunRemoveOrphanFilesInput: {
      /** @description Remove what is listed; without it, nothing is removed */
      yes?: boolean;
    };
    RunRetireFilesResult: {
      days: number;
      applied: boolean;
      projects: {
        root: string;
        runs: number;
        bytes: number;
        byKind: {
          artifacts?: number;
          logs?: number;
          source?: number;
        };
        runPaths: string[];
        sourceEntries: string[];
      }[];
      kept: {
        runId: string;
        /** @enum {string} */
        reason:
          | 'not_ended'
          | 'run_hold'
          | 'open_asks_or_waits'
          | 'live_sub_run'
          | 'live_continuation'
          | 'outside_workspace'
          | 'shared_database';
        detail?: string;
      }[];
      failed: {
        runId?: string;
        path: string;
        error: string;
      }[];
      unlocated: {
        runId: string;
        /** @enum {string} */
        reason: 'no_storage_root';
      }[];
      events:
        | {
            removed: number;
          }
        | {
            /** @enum {string} */
            kept: 'append_only_store';
          };
    };
    RunRetireFilesRefusalError: {
      error: string;
      refusal: components['schemas']['RunRetireFilesRefusal'];
    };
    RunRetireFilesRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'retention_off';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'removal_incomplete';
          message: string;
          result: {
            days: number;
            applied: boolean;
            projects: {
              root: string;
              runs: number;
              bytes: number;
              byKind: {
                artifacts?: number;
                logs?: number;
                source?: number;
              };
              runPaths: string[];
              sourceEntries: string[];
            }[];
            kept: {
              runId: string;
              /** @enum {string} */
              reason:
                | 'not_ended'
                | 'run_hold'
                | 'open_asks_or_waits'
                | 'live_sub_run'
                | 'live_continuation'
                | 'outside_workspace'
                | 'shared_database';
              detail?: string;
            }[];
            failed: {
              runId?: string;
              path: string;
              error: string;
            }[];
            unlocated: {
              runId: string;
              /** @enum {string} */
              reason: 'no_storage_root';
            }[];
            events:
              | {
                  removed: number;
                }
              | {
                  /** @enum {string} */
                  kept: 'append_only_store';
                };
          };
        };
    RunRetireFilesInput: {
      /** @description Remove what is listed; without it, nothing is removed */
      yes?: boolean;
    };
    NodeSessionResetResult: {
      workflow: string;
      scope: string | null;
      node: string | null;
      deleted: number;
    };
    NodeSessionResetRefusalError: {
      error: string;
      refusal: components['schemas']['NodeSessionResetRefusal'];
    };
    NodeSessionResetRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_scope';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    NodeSessionResetInput:
      | {
          /** @description The workflow whose persisted sessions to delete */
          workflow: string;
          /** @description Only this node's sessions */
          node?: string;
          /** @description The scope to delete them in: a conversation id, or "item:" followed by the item id for a context: same node */
          scope: string;
        }
      | {
          /** @description The workflow whose persisted sessions to delete */
          workflow: string;
          /** @description Only this node's sessions */
          node?: string;
          /**
           * @description Instead of scope: delete them in every scope
           * @enum {boolean}
           */
          allScopes: true;
        };
    ItemConfigSetResult: {
      items: {
        item: {
          projectKey: string;
          key: string;
        };
        runConfig: {
          source: {
            /** @enum {string} */
            kind: 'cli' | 'http';
            label: string;
          };
          keys: string[];
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        keeps: {
          runs: {
            id: string;
            workflow: string;
            status: string;
            startedAt: string;
          }[];
          queued: {
            requestId: string;
            workflow: string | null;
          }[];
          preparing: {
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            workflow: string | null;
          }[];
        };
      }[];
      unread: {
        key: string;
      }[];
    };
    ItemConfigSetRefusalError: {
      error: string;
      refusal: components['schemas']['ItemConfigSetRefusal'];
    };
    ItemConfigSetRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'config_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemConfigSetInput: {
      project: string;
      item?: string;
      config: string;
    };
    ItemOrderResult: {
      receiptId: string;
      project: {
        id: string;
        name: string;
      };
      item: {
        projectKey: string;
        key: string;
      };
      bindingId: string;
      workflowName: string;
      /** @description The start's id, which its run has too; null for one an older version recorded */
      startId: string | null;
      /** @enum {string} */
      status: 'admitted' | 'queued' | 'pending';
      runId: string | null;
      start: {
        receiptId: string;
        /** @enum {string} */
        outcome: 'matched' | 'unmatched' | 'unsupported' | 'malformed';
        reason?: string;
        bindings: {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          bindingId: string;
          hostId: string | null;
          workflow: string | null;
          /** @enum {string} */
          status: 'pending' | 'preparing' | 'failed' | 'rejected' | 'unmatched' | 'complete';
          error: string | null;
          retry: {
            attempts: number;
            at: string;
          } | null;
          retryable: boolean;
          refusal: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          } | null;
          disposition:
            | {
                /** @enum {string} */
                status: 'admitted';
                /** Format: uuid */
                requestId: string;
                /** Format: uuid */
                runId: string;
              }
            | {
                /** @enum {string} */
                status: 'queued';
                /** Format: uuid */
                requestId: string;
                blocker:
                  | {
                      /** @enum {string} */
                      kind: 'run';
                      /** Format: uuid */
                      id: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'request';
                      /** Format: uuid */
                      id: string;
                    };
              }
            | {
                /** @enum {string} */
                status: 'skipped';
                /** Format: uuid */
                requestId: string;
                blocker:
                  | {
                      /** @enum {string} */
                      kind: 'run';
                      /** Format: uuid */
                      id: string;
                    }
                  | {
                      /** @enum {string} */
                      kind: 'request';
                      /** Format: uuid */
                      id: string;
                    };
              }
            | null;
          withdrawn: boolean;
          replacedBy: string | null;
        }[];
        unread?: string;
      };
    };
    ItemOrderRefusalError: {
      error: string;
      refusal: components['schemas']['ItemOrderRefusal'];
    };
    ItemOrderRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'url_unresolved';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'wrong_subject';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'undeclared_input';
          message: string;
          accepts: string[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_repository';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'no_order_binding';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'several_order_bindings';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_open';
          message: string;
          item: {
            projectKey: string;
            key: string;
          };
          standing: {
            runId: string | null;
            /** @enum {string} */
            state: 'running' | 'waiting' | 'queued' | 'failed' | 'stopped' | 'done' | 'resting';
            pack: string | null;
          } | null;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId?: string | null;
          receiptId?: string;
        }
      | {
          /** @enum {string} */
          code: 'binding_unusable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'refused';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          refusal?: {
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
          };
        }
      | {
          /** @enum {string} */
          code: 'start_unreadable';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
        }
      | {
          /** @enum {string} */
          code: 'start_not_prepared';
          message: string;
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          receiptId: string;
          reason: string;
          retry: {
            /** @enum {string} */
            by: 'this_server' | 'installed_version' | 'running_process' | 'nothing' | 'unknown';
            command: string;
            wakeWith?: string[];
            notBefore?: string;
          };
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemOrderInput: {
      url: string;
      priority?: boolean;
      inputs?: {
        [key: string]: string;
      };
    };
    ItemTitleSetResult: {
      item: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
    };
    ItemRefusalError: {
      error: string;
      refusal: components['schemas']['ItemRefusal'];
    };
    ItemRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemTitleSetInput: {
      project: string;
      item: string;
      title: string;
    };
    ItemPrioritySetResult: {
      item: {
        projectKey: string;
        key: string;
      };
      priority: {
        own: boolean;
        inheritedFrom: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        }[];
      };
    };
    ItemPrioritySetInput: {
      project: string;
      item: string;
    };
    ItemPriorityWithdrawResult: {
      item: {
        projectKey: string;
        key: string;
      };
      priority: {
        own: boolean;
        inheritedFrom: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        }[];
      } | null;
    };
    ItemPriorityWithdrawRefusalError: {
      error: string;
      refusal: components['schemas']['ItemPriorityWithdrawRefusal'];
    };
    ItemPriorityWithdrawRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemPriorityWithdrawInput: {
      project: string;
      item: string;
    };
    ItemChangeRecordResult: {
      change: string;
      number: number | null;
      /** Format: date-time */
      recordedAt: string;
      fromRun: {
        runId: string;
        nodePath: string;
      } | null;
    };
    ItemChangeRecordRefusalError: {
      error: string;
      refusal: components['schemas']['ItemChangeRecordRefusal'];
    };
    ItemChangeRecordRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemChangeRecordInput: {
      project: string;
      item: string;
      change: string;
      number?: number;
    };
    ItemMergeRecordResult: {
      merge: {
        change: string;
        commit: string | null;
        /** Format: date-time */
        at: string;
        /** Format: date-time */
        recordedAt: string;
        via: string;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      };
      recorded: boolean;
      /**
       * @description With a branch: recorded (merge and landing written), landing_kept (merge written, the existing landing kept) or already_recorded (the merge and landing the item has are kept)
       * @enum {string}
       */
      outcome?: 'recorded' | 'landing_kept' | 'already_recorded';
    };
    ItemMergeRecordRefusalError: {
      error: string;
      refusal: components['schemas']['ItemMergeRecordRefusal'];
    };
    ItemMergeRecordRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemMergeRecordInput: {
      project: string;
      item: string;
      change: string;
      /** Format: date-time */
      at: string;
      commit?: string;
      /** @description The base branch the change landed on; recorded as the item's landing when it has none, never replacing one */
      branch?: string;
    };
    ItemEndResult: {
      end: {
        /** @enum {string} */
        kind: 'ended';
        id: string;
        reason: string;
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      };
      item: {
        projectKey: string;
        key: string;
      };
      refusedStarts: {
        ref: string;
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        workflow: string | null;
        refusedAt: string;
      }[];
    };
    ItemEndRefusalError: {
      error: string;
      refusal: components['schemas']['ItemEndRefusal'];
    };
    ItemEndRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'item_active';
          message: string;
          blocker:
            | {
                /** @enum {string} */
                kind: 'run';
                runId: string;
                /** @enum {string} */
                status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
              }
            | {
                /** @enum {string} */
                kind: 'queued_start';
                requestId: string;
              }
            | {
                /** @enum {string} */
                kind: 'open_ask';
                ref: string;
              }
            | {
                /** @enum {string} */
                kind: 'open_wait';
                runId: string;
              };
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemEndInput: {
      project: string;
      item: string;
      reason: string;
    };
    ItemListResult: {
      states: ('running' | 'waiting' | 'queued' | 'failed' | 'stopped' | 'done' | 'resting')[];
      items: components['schemas']['ItemListEntry'][];
      totals: {
        running: number;
        waiting: number;
        queued: number;
        failed: number;
        stopped: number;
        done: number;
        resting: number;
      };
    };
    ItemListEntry: {
      item: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      standing: {
        runId: string | null;
        /** @enum {string} */
        state: 'running' | 'waiting' | 'queued' | 'failed' | 'stopped' | 'done' | 'resting';
        pack: string | null;
      };
      run: {
        id: string;
        workflow: string;
        pack: {
          key: string;
          workflow: string;
        } | null;
        /** @enum {string} */
        status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
        outcome: string | null;
        /** Format: date-time */
        startedAt: string;
        /** Format: date-time */
        completedAt: string | null;
        cancelledByNode: {
          nodeId: string;
          reason: string;
        } | null;
      } | null;
      /** @description The item's current pull request, as Archon recorded it; a later run on the item may have opened it. `number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: the forge was not asked. Null when no pull request is recorded for the item. */
      pullRequest: {
        url: string;
        number: number | null;
        merged: boolean;
      } | null;
      waitsOn: (
        | {
            /** @enum {string} */
            on: 'attention';
            /** @enum {string} */
            kind:
              | 'ask'
              | 'usage_limit'
              | 'stalled'
              | 'unreadable'
              | 'owner_lost'
              | 'owner_elsewhere'
              | 'stopping'
              | 'overdue_wait'
              | 'stopped'
              | 'run_failed'
              | 'refused_start'
              | 'preparation_lost'
              | 'unreadable_start'
              | 'undrained_start'
              | 'unmet_hold'
              | 'drain_failed'
              | 'usage_limited_start'
              | 'no_waker'
              | 'unread_trigger_files'
              | 'overdue_clock'
              | 'event_sources'
              | 'container_leaked'
              | 'processes_left';
            ref: string;
            text: string;
          }
        | {
            event: string;
            /** @description The exact value the event will carry, e.g. the full commit id of the change's head; only an event with this value meets the wait. Or { branch: <name> } to wait until that branch has settled green; since_commit says which commits count. */
            about:
              | string
              | {
                  /** @description The branch's short name, such as 'dev', not 'refs/heads/dev'. */
                  branch: string;
                };
            subject: {
              /**
               * @description 'pr' for a pull request, 'issue' for an issue.
               * @enum {string}
               */
              kind: 'pr' | 'issue';
              /** @description The number of the pull request or issue on the forge. */
              number: number;
            } | null;
            /** Format: date-time */
            deadline: string;
            overdue: boolean;
            /** @enum {string} */
            on: 'event';
          }
        | {
            /** @enum {string} */
            on: 'item';
            item: {
              id: string;
              projectKey: string;
              key: string;
              title?: string | null;
            };
          }
        | {
            /** @enum {string} */
            on: 'start';
            /** @enum {string} */
            state: 'held' | 'preparing' | 'queued' | 'admitted';
            id: string;
            workflow: string | null;
            ahead?: number;
            /** @enum {string} */
            waitsFor?: 'checkout' | 'resource' | 'item' | 'install_hold' | 'hold' | 'run_limit';
          }
        | {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
            /** @enum {string} */
            on: 'hold';
          }
        | {
            /** @enum {string} */
            on: 'time';
            runId: string;
            /** Format: date-time */
            until: string;
          }
        | {
            /** @enum {string} */
            on: 'signal';
            runId: string;
            event: string;
            ref: string;
            /** Format: date-time */
            until: string;
          }
        | {
            /** @enum {string} */
            on: 'sub_runs';
            runId: string;
            count: number;
          }
        | {
            /** @enum {string} */
            on: 'resume';
            runId: string;
          }
      )[];
      degraded: {
        /** @enum {string} */
        type: 'degraded';
        /** @enum {string} */
        reason: 'run_unreadable';
        runId?: string;
      }[];
    };
    ItemListRefusalError: {
      error: string;
      refusal: components['schemas']['ItemListRefusal'];
    };
    ItemListRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    ItemListInput: {
      project: string;
      state?: ('running' | 'waiting' | 'queued' | 'failed' | 'stopped' | 'done' | 'resting')[];
    };
    RulingRecordResult: {
      ruling: {
        /** @enum {string} */
        kind: 'ruling';
        id: string;
        text: string;
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
        withdrawn: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        } | null;
      };
      item: {
        projectKey: string;
        key: string;
      };
      unreached: (
        | {
            /** @enum {string} */
            phase: 'queued';
            startId: string;
            requestId: string;
            workflow: string | null;
            receivedAt: string;
          }
        | {
            /** @enum {string} */
            phase: 'unprepared';
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            workflow: string | null;
            receivedAt: string;
          }
      )[];
    };
    RulingRecordRefusalError: {
      error: string;
      refusal: components['schemas']['RulingRecordRefusal'];
    };
    RulingRecordRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RulingRecordInput: {
      project: string;
      item: string;
      text: string;
    };
    RulingWithdrawResult: {
      ruling: {
        /** @enum {string} */
        kind: 'ruling';
        id: string;
        text: string;
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
        withdrawn: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        } | null;
      };
      item: {
        projectKey: string;
        key: string;
      };
      unreached: (
        | {
            /** @enum {string} */
            phase: 'queued';
            startId: string;
            requestId: string;
            workflow: string | null;
            receivedAt: string;
          }
        | {
            /** @enum {string} */
            phase: 'unprepared';
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            workflow: string | null;
            receivedAt: string;
          }
      )[];
    };
    RulingWithdrawRefusalError: {
      error: string;
      refusal: components['schemas']['RulingWithdrawRefusal'];
    };
    RulingWithdrawRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_ruling';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'already_withdrawn';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    RulingWithdrawInput: {
      ruling: string;
    };
    LandingRecordResult: {
      landing: {
        branch: string;
        /** Format: date-time */
        recordedAt: string;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      };
      item: {
        projectKey: string;
        key: string;
      };
      create:
        | {
            remote: string;
            /** @enum {string} */
            status: 'created';
            commit: string;
          }
        | {
            remote: string;
            /** @enum {string} */
            status: 'exists';
          }
        | null;
    };
    LandingRecordRefusalError: {
      error: string;
      refusal: components['schemas']['LandingRecordRefusal'];
    };
    LandingRecordRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_start_point';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'create_failed';
          message: string;
        };
    LandingRecordInput: {
      project: string;
      item: string;
      branch: string;
      /** @description Create the branch on the project's remote from this commit or branch (origin/main for that remote's tip) before recording it; a branch the remote already has is left where it is */
      from?: string;
    };
    LinkRecordResult: {
      link: {
        id: string;
        /** @enum {string} */
        kind: 'depends_on' | 'part_of' | 'duplicate_of';
        from: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        to: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
        ended: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        } | null;
      };
      created: boolean;
    };
    LinkRecordRefusalError: {
      error: string;
      refusal: components['schemas']['LinkRecordRefusal'];
    };
    LinkRecordRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'self_link';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    LinkRecordInput: {
      project: string;
      item: string;
      /** @enum {string} */
      kind: 'depends_on' | 'part_of' | 'duplicate_of';
      to: string;
    };
    LinkWithdrawResult: {
      link: {
        id: string;
        /** @enum {string} */
        kind: 'depends_on' | 'part_of' | 'duplicate_of';
        from: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        to: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
        ended: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        } | null;
      };
    };
    LinkWithdrawRefusalError: {
      error: string;
      refusal: components['schemas']['LinkWithdrawRefusal'];
    };
    LinkWithdrawRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'unknown_link';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'outside_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'already_ended';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    LinkWithdrawInput: {
      link: string;
      project?: string;
    };
    CapacityListResult: {
      resources: {
        resource: string;
        limit: number;
        /** @enum {string} */
        source: 'install_config' | 'start';
        holders: {
          runId: string;
          workflowName: string | null;
        }[];
        waiters: {
          runId: string;
          workflowName: string | null;
          since: string;
        }[];
        queued: {
          requestId: string;
          hostId: string;
          workflowName: string | null;
        }[];
      }[];
      attempts: (
        | {
            provider: string;
            attemptId: string;
            acquiredAt: string;
            owner: {
              host: string;
              pid: number;
            };
            ownerOnThisHost: boolean;
          }
        | {
            provider: string;
            attemptId: string;
            acquiredAt: string;
            owner: unknown;
            invalidOwner: string;
          }
      )[];
    };
    CapacityRefusalError: {
      error: string;
      refusal: components['schemas']['CapacityRefusal'];
    };
    CapacityRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'config_refused';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    CapacitySetResult: {
      resource: string;
      limit: number;
      previous: number | null;
      drainedHosts: string[];
      refusedStarts: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        itemKey: string | null;
        reason: string;
        limit?: {
          name: string;
          starts: number;
          granted: number;
          used: number;
          bindingId: string;
          workflow: string;
          receiptId?: string;
          startId?: string;
        };
        fileSetting?: {
          setting: string;
          path: string;
          /** @enum {string} */
          origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
          settingsFile?: string;
        };
        checkoutHeld?: {
          runId: string;
          /** @enum {string} */
          waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
          itemKey?: string;
          requestId?: string;
        };
        binding?: {
          file: string;
          reason: string;
          fix: string;
        };
        route?:
          | {
              /** @enum {string} */
              kind: 'redeliver';
              deliveryId: string;
            }
          | {
              /** @enum {string} */
              kind: 'resend';
              messageId: string;
            }
          | {
              /** @enum {string} */
              kind: 'readd_label';
              label: string;
            }
          | {
              /** @enum {string} */
              kind: 'wake';
            };
        fault?:
          | {
              /** @enum {string} */
              kind: 'input';
              input: string;
              field: string;
              /** @enum {string} */
              problem: 'missing' | 'unusable';
            }
          | {
              /** @enum {string} */
              kind: 'item';
              field: string;
              /** @enum {string} */
              problem: 'missing' | 'unusable';
            }
          | {
              /** @enum {string} */
              kind: 'wake';
              field: string;
              /** @enum {string} */
              problem: 'missing' | 'unusable';
            }
          | {
              /** @enum {string} */
              kind: 'checkout';
            }
          | {
              /** @enum {string} */
              kind: 'unnamed';
            };
        problem?: string;
        inputs?: string[];
        reasonText: string;
        restartOf?: string;
        timer?: boolean;
        standsAlone?: boolean;
        laterRun?: string;
        retryable: boolean;
        lines: string[];
      }[];
      retryingStarts: {
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string;
        workflow: string;
        problem: string;
        retry: {
          attempts: number;
          at: string;
        };
        lines: string[];
      }[];
      failures: {
        hostId?: string;
        /** @enum {boolean} */
        notRun?: true;
        error: string;
      }[];
      slot: {
        resource: string;
        limit: number;
        /** @enum {string} */
        source: 'install_config' | 'start';
        holders: {
          runId: string;
          workflowName: string | null;
        }[];
        waiters: {
          runId: string;
          workflowName: string | null;
          since: string;
        }[];
        queued: {
          requestId: string;
          hostId: string;
          workflowName: string | null;
        }[];
      } | null;
      undrainedHosts: string[];
    };
    CapacitySetInput: {
      resource: string;
      limit: number;
    };
    CapacityReleaseResult: {
      attempt: string;
    };
    CapacityReleaseRefusalError: {
      error: string;
      refusal: components['schemas']['CapacityReleaseRefusal'];
    };
    CapacityReleaseRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_attempt';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'owner_running';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    CapacityReleaseInput: {
      attempt: string;
    };
    TrackerReleaseResult: {
      project: string;
      /** @enum {string} */
      outcome: 'released' | 'not_held';
    };
    TrackerReleaseRefusalError: {
      error: string;
      refusal: components['schemas']['TrackerReleaseRefusal'];
    };
    TrackerReleaseRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'untracked_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'owner_running';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    TrackerReleaseInput: {
      project: string;
    };
    IsolationListResult: {
      projects: {
        codebaseId: string;
        repositoryUrl: string | null;
        path: string;
        problem?: {
          /** @enum {string} */
          kind: 'relative_path' | 'missing_checkout' | 'unreadable_checkout';
          message: string;
        };
        environments: {
          id: string;
          branchName: string;
          workflowId: string;
          workflowType: string;
          workingPath: string;
          createdByPlatform: string | null;
          daysSinceActivity: number;
          cleanupSkipReason?: string;
        }[];
      }[];
      totalEnvironments: number;
      containers: {
        envId: string;
        codebaseName: string;
        workingPath: string;
        ageDays: number;
        runId: string | null;
        runStatus:
          | 'pending'
          | 'running'
          | 'completed'
          | 'failed'
          | 'cancelled'
          | 'paused'
          | 'lookup-failed'
          | null;
      }[];
    };
    IsolationRefusalError: {
      error: string;
      refusal: components['schemas']['IsolationRefusal'];
    };
    IsolationRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_branch';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'branch_ambiguous';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_a_worktree';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'completion_blocked';
          message: string;
          blockers: {
            /** @enum {string} */
            reason:
              | 'uncommitted_work'
              | 'uncommitted_unverified'
              | 'held'
              | 'holder_unverified'
              | 'remote_ambiguous'
              | 'remote_unverified'
              | 'open_pull_request'
              | 'pull_request_unverified'
              | 'remote_branch_missing'
              | 'remote_branch_unverified'
              | 'unpushed_commits'
              | 'unique_commits'
              | 'commits_unverified';
            message: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_removable';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'removal_incomplete';
          message: string;
        };
    IsolationCleanupStaleResult: {
      days: number;
      projects: {
        codebaseId: string;
        repositoryUrl: string | null;
        path: string;
        repositoryGone?: {
          reason: string;
          release: {
            /** @enum {string} */
            operation: 'isolationCleanupMerged';
            input: {
              /** @enum {boolean} */
              releaseGone: true;
            };
          };
          environments: {
            branchName: string;
            workingPath: string;
          }[];
        };
        ghostsReconciled: number;
        unknownPlatform: {
          branchName: string;
          reason: string;
        }[];
        worktrees: (
          | {
              envId: string;
              codebaseId: string;
              branchName: string;
              workingPath: string;
              warnings: string[];
              /** @enum {string} */
              outcome: 'cleaned';
              released?: {
                runId: string;
                /** @enum {string} */
                reason: 'merged' | 'PR closed' | 'stale';
              };
            }
          | {
              envId: string;
              codebaseId: string;
              branchName: string;
              workingPath: string;
              warnings: string[];
              /** @enum {string} */
              outcome: 'skipped';
              reason: string;
            }
          | {
              envId: string;
              codebaseId: string;
              branchName: string;
              workingPath: string;
              warnings: string[];
              /** @enum {string} */
              outcome: 'failed';
              reason: string;
            }
        )[];
        containers: {
          removed: string[];
          skipped: {
            id: string;
            reason: string;
          }[];
          errors: {
            id: string;
            error: string;
          }[];
        };
        error?: string;
      }[];
      totals: {
        cleaned: number;
        skipped: number;
        failed: number;
        notChecked: number;
      };
    };
    IsolationCleanupStaleInput: {
      /** @description Remove worktrees inactive for this many days or more, and containers created that long ago */
      days: number;
    };
    IsolationCleanupMergedResult: {
      projects: ({
        codebaseId: string;
        repositoryUrl: string | null;
        path: string;
      } & (
        | {
            /** @enum {string} */
            kind: 'swept';
            result: {
              errors: {
                branchName: string;
                error: string;
              }[];
              removed: string[];
              warnings: {
                branchName: string;
                message: string;
              }[];
              notes: {
                branchName: string;
                message: string;
              }[];
              skipped: {
                branchName: string;
                reason: string;
              }[];
              releasedFailedRuns: {
                runId: string;
                /** @enum {string} */
                reason: 'merged' | 'PR closed' | 'stale';
                branchName: string;
              }[];
            };
          }
        | {
            reason: string;
            release: {
              /** @enum {string} */
              operation: 'isolationCleanupMerged';
              input: {
                /** @enum {boolean} */
                releaseGone: true;
              };
            };
            environments: {
              branchName: string;
              workingPath: string;
            }[];
            /** @enum {string} */
            kind: 'repository-gone';
            /** @enum {boolean} */
            released: false;
          }
        | {
            /** @enum {string} */
            kind: 'repository-gone';
            /** @enum {boolean} */
            released: true;
            releases: (
              | {
                  branchName: string;
                  workingPath: string;
                  /** @enum {string} */
                  kind: 'released';
                  /** @enum {string} */
                  directory: 'removed' | 'already-gone' | 'kept-outside-base';
                }
              | {
                  branchName: string;
                  workingPath: string;
                  /** @enum {string} */
                  kind: 'held';
                  reason: string;
                }
              | {
                  branchName: string;
                  workingPath: string;
                  /** @enum {string} */
                  kind: 'refused';
                  reason: string;
                }
              | {
                  branchName: string;
                  workingPath: string;
                  /** @enum {string} */
                  kind: 'failed';
                  error: string;
                }
            )[];
          }
        | {
            /** @enum {string} */
            kind: 'failed';
            error: string;
          }
      ))[];
      totals: {
        cleaned: number;
        skipped: number;
        failed: number;
        notChecked: number;
      };
    };
    IsolationCleanupMergedInput: {
      includeClosed?: boolean;
      releaseGone?: boolean;
    };
    IsolationCompleteResult: {
      branch: string;
      codebaseId: string;
      workingPath: string;
      branchDeleted: boolean | null;
      warnings: string[];
      notes: string[];
    };
    IsolationCompleteInput: {
      /** @description The branch whose worktree and local branch to remove */
      branch: string;
      /**
       * @description Remove even when the completion checks or a holder refuse it
       * @enum {boolean}
       */
      force?: true;
    };
    BackupCreateResult: {
      path: string;
      takenAt: string;
      database: {
        /** @enum {string} */
        quickCheck: 'ok';
        bytes: number;
      };
      files: {
        name: string;
        secret: boolean;
        bytes: number;
      }[];
      unclassified: string[];
      notHeld: {
        name: string;
        path: string;
        reason: string;
      }[];
    };
    BackupRefusalError: {
      error: string;
      refusal: components['schemas']['BackupRefusal'];
    };
    BackupRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'store_not_copyable';
          message: string;
          /** @enum {string} */
          store: 'postgresql' | 'files';
        }
      | {
          /** @enum {string} */
          code: 'store_absent';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'destination_inside_home';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'destination_missing';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'copy_failed';
          message: string;
          verdict?: string;
        }
      | {
          /** @enum {string} */
          code: 'backup_missing';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'backup_unreadable';
          message: string;
          reason: string;
        }
      | {
          /** @enum {string} */
          code: 'backup_incomplete';
          message: string;
          missing: string[];
        }
      | {
          /** @enum {string} */
          code: 'server_running';
          message: string;
          pid: number;
          port: number;
        }
      | {
          /** @enum {string} */
          code: 'waker_may_run';
          message: string;
          /** @enum {string} */
          record: 'store' | 'job' | 'once' | 'watch' | 'unreadable';
          path?: string;
        }
      | {
          /** @enum {string} */
          code: 'install_held';
          message: string;
          setBy: string;
          setAt: string;
        }
      | {
          /** @enum {string} */
          code: 'runs_live';
          message: string;
          runs: {
            runId: string;
            /** @enum {string} */
            state: 'live' | 'waiting';
          }[];
        }
      | {
          /** @enum {string} */
          code: 'store_in_use';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'store_unreadable';
          message: string;
          reason: string;
        }
      | {
          /** @enum {string} */
          code: 'store_not_compactable';
          message: string;
          /** @enum {string} */
          store: 'postgresql' | 'files';
        }
      | {
          /** @enum {string} */
          code: 'disk_insufficient';
          message: string;
          freeBytes: number;
          neededBytes: number;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    BackupCreateInput: {
      to: string;
      /**
       * @description Allow a destination inside the home, which deleting the home would delete too
       * @enum {boolean}
       */
      insideHome?: true;
    };
    BackupListResult: {
      backups: {
        name: string;
        path: string;
        takenAt: string;
        schedule?: string;
        install: {
          home: string;
          storeId?: string;
        };
        engineVersion: string;
        database: {
          /** @enum {string} */
          quickCheck: 'ok';
          bytes: number;
          present: boolean;
        };
        files: {
          name: string;
          secret: boolean;
          bytes: number;
          present: boolean;
        }[];
        unclassified: string[];
        notHeld: {
          name: string;
          path: string;
          reason: string;
        }[];
      }[];
      unreadable: {
        name: string;
        reason: string;
      }[];
    };
    BackupRestoreResult: {
      backup: string;
      takenAt: string;
      fromHome: string;
      database: {
        /** @enum {string} */
        quickCheck: 'ok';
        bytes: number;
      };
      files: {
        name: string;
        secret: boolean;
        path: string;
      }[];
      external: {
        name: string;
        path: string;
        restored: boolean;
        reason?: string;
      }[];
      replaced: string | null;
      restoredStore: {
        hold: {
          setBy: string;
          setAt: string;
        } | null;
        runs: {
          live: string[];
          paused: number;
        };
      };
    };
    BackupRestoreInput: {
      /** @description The absolute path of a backup directory, as the backup list names it */
      backup: string;
    };
    BackupCompactResult: {
      database: string;
      before: {
        bytes: number;
      };
      after: {
        bytes: number;
      };
      /** @enum {string} */
      quickCheck: 'ok';
    };
    BackupCompactInput: Record<string, never>;
    DatabaseRecreateTablesResult: {
      recreated: string[];
      message: string;
    };
    DatabaseRecreateTablesRefusalError: {
      error: string;
      refusal: components['schemas']['DatabaseRecreateTablesRefusal'];
    };
    DatabaseRecreateTablesRefusal:
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'store_not_postgresql';
          message: string;
        };
    DatabaseRecreateTablesInput: Record<string, never>;
    HoldSetResult: {
      hold: {
        id: string;
        target:
          | {
              /** @enum {string} */
              scope: 'install';
            }
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'run';
              runId: string;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        setId: string | null;
        until:
          | {
              /** @enum {string} */
              kind: 'item_landed';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'pull_request_merged';
              pullRequest: string;
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'unreadable';
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | null;
      };
      alreadySet: boolean;
    };
    HoldRefusalError: {
      error: string;
      refusal: components['schemas']['HoldRefusal'];
    };
    HoldRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'allowed';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'held';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'not_held';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'conditional';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_item';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'waits_on_itself';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'nothing_to_withdraw';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    HoldSetInput:
      | {
          project: string;
          /** @description With project: the item in it, and the items part_of it */
          item?: string;
          reason?: string;
        }
      | {
          /**
           * @description The whole install, every new run on it, instead of project
           * @enum {boolean}
           */
          install: true;
          reason?: string;
        }
      | {
          project: string;
          /** @description With project: the item in it, and the items part_of it */
          item: string;
          /** @description Hold the item only until this item of the same project has landed: its merge is recorded, or, for a work order, every part has landed. Archon must already know the item: something is recorded on it, such as a title */
          untilItem: string;
          reason?: string;
        }
      | {
          project: string;
          /** @description With project: the item in it, and the items part_of it */
          item: string;
          /** @description Hold the item only until the pull request at this URL has merged, whoever merges it. It need not belong to an item */
          untilPullRequest: string;
          reason?: string;
        };
    HoldAllowResult: {
      allows: {
        target:
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        excepts: {
          id: string;
          target:
            | {
                /** @enum {string} */
                scope: 'install';
              }
            | {
                /** @enum {string} */
                scope: 'project';
                projectKey: string;
                project: {
                  id: string;
                  name: string;
                } | null;
              }
            | {
                /** @enum {string} */
                scope: 'item';
                item: {
                  id: string;
                  projectKey: string;
                  key: string;
                  title?: string | null;
                };
                project: {
                  id: string;
                  name: string;
                } | null;
              }
            | {
                /** @enum {string} */
                scope: 'run';
                runId: string;
              };
          setBy: string;
          /** Format: date-time */
          setAt: string;
          reason: string | null;
          setId: string | null;
          until:
            | {
                /** @enum {string} */
                kind: 'item_landed';
                item: {
                  id: string;
                  projectKey: string;
                  key: string;
                  title?: string | null;
                };
                read: {
                  /** @enum {string} */
                  answer: 'not_yet' | 'met' | 'cannot';
                  why: string;
                  /** Format: date-time */
                  at: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'pull_request_merged';
                pullRequest: string;
                read: {
                  /** @enum {string} */
                  answer: 'not_yet' | 'met' | 'cannot';
                  why: string;
                  /** Format: date-time */
                  at: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'unreadable';
                read: {
                  /** @enum {string} */
                  answer: 'not_yet' | 'met' | 'cannot';
                  why: string;
                  /** Format: date-time */
                  at: string;
                };
              }
            | null;
        };
      }[];
      alreadySet: boolean;
      stillHeld: (
        | {
            /** @enum {string} */
            kind: 'trigger';
            holds: {
              id: string;
              target:
                | {
                    /** @enum {string} */
                    scope: 'install';
                  }
                | {
                    /** @enum {string} */
                    scope: 'project';
                    projectKey: string;
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'item';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'run';
                    runId: string;
                  };
              setBy: string;
              /** Format: date-time */
              setAt: string;
              reason: string | null;
              setId: string | null;
              until:
                | {
                    /** @enum {string} */
                    kind: 'item_landed';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'pull_request_merged';
                    pullRequest: string;
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'unreadable';
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | null;
            }[];
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            codebaseId: string | null;
            hostId: string | null;
            workflow: string | null;
            cwd: string | null;
            itemKey: string | null;
            receivedAt: string;
            problem: string | null;
            retry: {
              attempts: number;
              at: string;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'queued';
            holds: {
              id: string;
              target:
                | {
                    /** @enum {string} */
                    scope: 'install';
                  }
                | {
                    /** @enum {string} */
                    scope: 'project';
                    projectKey: string;
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'item';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'run';
                    runId: string;
                  };
              setBy: string;
              /** Format: date-time */
              setAt: string;
              reason: string | null;
              setId: string | null;
              until:
                | {
                    /** @enum {string} */
                    kind: 'item_landed';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'pull_request_merged';
                    pullRequest: string;
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'unreadable';
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | null;
            }[];
            startId: string;
            requestId: string;
            hostId: string;
            resource: string;
            workflow: string | null;
            queuedAt: string;
          }
      )[];
      waitingHosts: string[];
      drainedHosts: string[];
      refusedStarts: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        itemKey: string | null;
        reason: string;
        limit?: {
          name: string;
          starts: number;
          granted: number;
          used: number;
          bindingId: string;
          workflow: string;
          receiptId?: string;
          startId?: string;
        };
        fileSetting?: {
          setting: string;
          path: string;
          /** @enum {string} */
          origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
          settingsFile?: string;
        };
        checkoutHeld?: {
          runId: string;
          /** @enum {string} */
          waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
          itemKey?: string;
          requestId?: string;
        };
        binding?: {
          file: string;
          reason: string;
          fix: string;
        };
        route?:
          | {
              /** @enum {string} */
              kind: 'redeliver';
              deliveryId: string;
            }
          | {
              /** @enum {string} */
              kind: 'resend';
              messageId: string;
            }
          | {
              /** @enum {string} */
              kind: 'readd_label';
              label: string;
            }
          | {
              /** @enum {string} */
              kind: 'wake';
            };
        fault?:
          | {
              /** @enum {string} */
              kind: 'input';
              input: string;
              field: string;
              /** @enum {string} */
              problem: 'missing' | 'unusable';
            }
          | {
              /** @enum {string} */
              kind: 'item';
              field: string;
              /** @enum {string} */
              problem: 'missing' | 'unusable';
            }
          | {
              /** @enum {string} */
              kind: 'wake';
              field: string;
              /** @enum {string} */
              problem: 'missing' | 'unusable';
            }
          | {
              /** @enum {string} */
              kind: 'checkout';
            }
          | {
              /** @enum {string} */
              kind: 'unnamed';
            };
        problem?: string;
        inputs?: string[];
        reasonText: string;
        restartOf?: string;
        timer?: boolean;
        standsAlone?: boolean;
        laterRun?: string;
        retryable: boolean;
        lines: string[];
      }[];
      retryingStarts: {
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string;
        workflow: string;
        problem: string;
        retry: {
          attempts: number;
          at: string;
        };
        lines: string[];
      }[];
      failures: {
        hostId?: string;
        /** @enum {boolean} */
        notRun?: true;
        error: string;
      }[];
      undrainedHosts: string[];
    };
    HoldAllowInput: {
      project: string;
      /** @description With project: the item in it, and the items part_of it */
      item?: string;
      reason?: string;
    };
    HoldWithdrawResult:
      | {
          /** @enum {string} */
          withdrawn: 'hold';
          hold: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          };
          setByOther: boolean;
          allows: {
            target:
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            excepts: {
              id: string;
              target:
                | {
                    /** @enum {string} */
                    scope: 'install';
                  }
                | {
                    /** @enum {string} */
                    scope: 'project';
                    projectKey: string;
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'item';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'run';
                    runId: string;
                  };
              setBy: string;
              /** Format: date-time */
              setAt: string;
              reason: string | null;
              setId: string | null;
              until:
                | {
                    /** @enum {string} */
                    kind: 'item_landed';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'pull_request_merged';
                    pullRequest: string;
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'unreadable';
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | null;
            };
          }[];
          stillHeld: (
            | {
                /** @enum {string} */
                kind: 'trigger';
                holds: {
                  id: string;
                  target:
                    | {
                        /** @enum {string} */
                        scope: 'install';
                      }
                    | {
                        /** @enum {string} */
                        scope: 'project';
                        projectKey: string;
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'item';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'run';
                        runId: string;
                      };
                  setBy: string;
                  /** Format: date-time */
                  setAt: string;
                  reason: string | null;
                  setId: string | null;
                  until:
                    | {
                        /** @enum {string} */
                        kind: 'item_landed';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'pull_request_merged';
                        pullRequest: string;
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'unreadable';
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | null;
                }[];
                /** @description The start's id, which its run has too; null for one an older version recorded */
                startId: string | null;
                receiptId: string;
                bindingId: string;
                codebaseId: string | null;
                hostId: string | null;
                workflow: string | null;
                cwd: string | null;
                itemKey: string | null;
                receivedAt: string;
                problem: string | null;
                retry: {
                  attempts: number;
                  at: string;
                } | null;
              }
            | {
                /** @enum {string} */
                kind: 'queued';
                holds: {
                  id: string;
                  target:
                    | {
                        /** @enum {string} */
                        scope: 'install';
                      }
                    | {
                        /** @enum {string} */
                        scope: 'project';
                        projectKey: string;
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'item';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'run';
                        runId: string;
                      };
                  setBy: string;
                  /** Format: date-time */
                  setAt: string;
                  reason: string | null;
                  setId: string | null;
                  until:
                    | {
                        /** @enum {string} */
                        kind: 'item_landed';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'pull_request_merged';
                        pullRequest: string;
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'unreadable';
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | null;
                }[];
                startId: string;
                requestId: string;
                hostId: string;
                resource: string;
                workflow: string | null;
                queuedAt: string;
              }
          )[];
          waitingHosts: string[];
          drainedHosts: string[];
          refusedStarts: {
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            hostId: string | null;
            workflow: string | null;
            itemKey: string | null;
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
            reasonText: string;
            restartOf?: string;
            timer?: boolean;
            standsAlone?: boolean;
            laterRun?: string;
            retryable: boolean;
            lines: string[];
          }[];
          retryingStarts: {
            startId: string | null;
            receiptId: string;
            bindingId: string;
            hostId: string;
            workflow: string;
            problem: string;
            retry: {
              attempts: number;
              at: string;
            };
            lines: string[];
          }[];
          failures: {
            hostId?: string;
            /** @enum {boolean} */
            notRun?: true;
            error: string;
          }[];
          undrainedHosts: string[];
        }
      | {
          /** @enum {string} */
          withdrawn: 'allow';
          allows: {
            target:
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            excepts: {
              id: string;
              target:
                | {
                    /** @enum {string} */
                    scope: 'install';
                  }
                | {
                    /** @enum {string} */
                    scope: 'project';
                    projectKey: string;
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'item';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    project: {
                      id: string;
                      name: string;
                    } | null;
                  }
                | {
                    /** @enum {string} */
                    scope: 'run';
                    runId: string;
                  };
              setBy: string;
              /** Format: date-time */
              setAt: string;
              reason: string | null;
              setId: string | null;
              until:
                | {
                    /** @enum {string} */
                    kind: 'item_landed';
                    item: {
                      id: string;
                      projectKey: string;
                      key: string;
                      title?: string | null;
                    };
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'pull_request_merged';
                    pullRequest: string;
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | {
                    /** @enum {string} */
                    kind: 'unreadable';
                    read: {
                      /** @enum {string} */
                      answer: 'not_yet' | 'met' | 'cannot';
                      why: string;
                      /** Format: date-time */
                      at: string;
                    };
                  }
                | null;
            };
          }[];
          stillHeld: (
            | {
                /** @enum {string} */
                kind: 'trigger';
                holds: {
                  id: string;
                  target:
                    | {
                        /** @enum {string} */
                        scope: 'install';
                      }
                    | {
                        /** @enum {string} */
                        scope: 'project';
                        projectKey: string;
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'item';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'run';
                        runId: string;
                      };
                  setBy: string;
                  /** Format: date-time */
                  setAt: string;
                  reason: string | null;
                  setId: string | null;
                  until:
                    | {
                        /** @enum {string} */
                        kind: 'item_landed';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'pull_request_merged';
                        pullRequest: string;
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'unreadable';
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | null;
                }[];
                /** @description The start's id, which its run has too; null for one an older version recorded */
                startId: string | null;
                receiptId: string;
                bindingId: string;
                codebaseId: string | null;
                hostId: string | null;
                workflow: string | null;
                cwd: string | null;
                itemKey: string | null;
                receivedAt: string;
                problem: string | null;
                retry: {
                  attempts: number;
                  at: string;
                } | null;
              }
            | {
                /** @enum {string} */
                kind: 'queued';
                holds: {
                  id: string;
                  target:
                    | {
                        /** @enum {string} */
                        scope: 'install';
                      }
                    | {
                        /** @enum {string} */
                        scope: 'project';
                        projectKey: string;
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'item';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        project: {
                          id: string;
                          name: string;
                        } | null;
                      }
                    | {
                        /** @enum {string} */
                        scope: 'run';
                        runId: string;
                      };
                  setBy: string;
                  /** Format: date-time */
                  setAt: string;
                  reason: string | null;
                  setId: string | null;
                  until:
                    | {
                        /** @enum {string} */
                        kind: 'item_landed';
                        item: {
                          id: string;
                          projectKey: string;
                          key: string;
                          title?: string | null;
                        };
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'pull_request_merged';
                        pullRequest: string;
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | {
                        /** @enum {string} */
                        kind: 'unreadable';
                        read: {
                          /** @enum {string} */
                          answer: 'not_yet' | 'met' | 'cannot';
                          why: string;
                          /** Format: date-time */
                          at: string;
                        };
                      }
                    | null;
                }[];
                startId: string;
                requestId: string;
                hostId: string;
                resource: string;
                workflow: string | null;
                queuedAt: string;
              }
          )[];
          waitingHosts: string[];
          drainedHosts: string[];
          refusedStarts: {
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            bindingId: string;
            hostId: string | null;
            workflow: string | null;
            itemKey: string | null;
            reason: string;
            limit?: {
              name: string;
              starts: number;
              granted: number;
              used: number;
              bindingId: string;
              workflow: string;
              receiptId?: string;
              startId?: string;
            };
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            fault?:
              | {
                  /** @enum {string} */
                  kind: 'input';
                  input: string;
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'item';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                  field: string;
                  /** @enum {string} */
                  problem: 'missing' | 'unusable';
                }
              | {
                  /** @enum {string} */
                  kind: 'checkout';
                }
              | {
                  /** @enum {string} */
                  kind: 'unnamed';
                };
            problem?: string;
            inputs?: string[];
            reasonText: string;
            restartOf?: string;
            timer?: boolean;
            standsAlone?: boolean;
            laterRun?: string;
            retryable: boolean;
            lines: string[];
          }[];
          retryingStarts: {
            startId: string | null;
            receiptId: string;
            bindingId: string;
            hostId: string;
            workflow: string;
            problem: string;
            retry: {
              attempts: number;
              at: string;
            };
            lines: string[];
          }[];
          failures: {
            hostId?: string;
            /** @enum {boolean} */
            notRun?: true;
            error: string;
          }[];
          undrainedHosts: string[];
        };
    HoldWithdrawInput:
      | {
          project: string;
          /** @description With project: the item in it, and the items part_of it */
          item?: string;
          /** @description Withdraw only the scope's hold whose setId is this one; a condition (untilItem, untilPullRequest) is withdrawn only this way */
          setId?: string;
        }
      | {
          /**
           * @description The whole install, every new run on it, instead of project
           * @enum {boolean}
           */
          install: true;
          /** @description Withdraw only the scope's hold whose setId is this one; a condition (untilItem, untilPullRequest) is withdrawn only this way */
          setId?: string;
        }
      | {
          /** @description The ended run whose hold to withdraw, once what its commands left running has stopped */
          run: string;
          /** @description Withdraw only the scope's hold whose setId is this one; a condition (untilItem, untilPullRequest) is withdrawn only this way */
          setId?: string;
        };
    HoldListResult: {
      holds: {
        id: string;
        target:
          | {
              /** @enum {string} */
              scope: 'install';
            }
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'run';
              runId: string;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        setId: string | null;
        until:
          | {
              /** @enum {string} */
              kind: 'item_landed';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'pull_request_merged';
              pullRequest: string;
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'unreadable';
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | null;
      }[];
      allows: {
        target:
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        excepts: {
          id: string;
          target:
            | {
                /** @enum {string} */
                scope: 'install';
              }
            | {
                /** @enum {string} */
                scope: 'project';
                projectKey: string;
                project: {
                  id: string;
                  name: string;
                } | null;
              }
            | {
                /** @enum {string} */
                scope: 'item';
                item: {
                  id: string;
                  projectKey: string;
                  key: string;
                  title?: string | null;
                };
                project: {
                  id: string;
                  name: string;
                } | null;
              }
            | {
                /** @enum {string} */
                scope: 'run';
                runId: string;
              };
          setBy: string;
          /** Format: date-time */
          setAt: string;
          reason: string | null;
          setId: string | null;
          until:
            | {
                /** @enum {string} */
                kind: 'item_landed';
                item: {
                  id: string;
                  projectKey: string;
                  key: string;
                  title?: string | null;
                };
                read: {
                  /** @enum {string} */
                  answer: 'not_yet' | 'met' | 'cannot';
                  why: string;
                  /** Format: date-time */
                  at: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'pull_request_merged';
                pullRequest: string;
                read: {
                  /** @enum {string} */
                  answer: 'not_yet' | 'met' | 'cannot';
                  why: string;
                  /** Format: date-time */
                  at: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'unreadable';
                read: {
                  /** @enum {string} */
                  answer: 'not_yet' | 'met' | 'cannot';
                  why: string;
                  /** Format: date-time */
                  at: string;
                };
              }
            | null;
        };
      }[];
    };
    CredentialUseResult: {
      vendor: string;
      projectKey: string | null;
      default: {
        vendor: string;
        projectKey: string | null;
        name: string;
        setBy: string;
        setAt: string;
      } | null;
      previous: string | null;
    };
    CredentialRefusalError: {
      error: string;
      refusal: components['schemas']['CredentialRefusal'];
    };
    CredentialRefusal:
      | {
          /** @enum {string} */
          code: 'unknown_project';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'project_ambiguous';
          message: string;
          candidates: {
            id: string;
            name: string;
          }[];
        }
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_vendor';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_credential';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    CredentialUseInput:
      | {
          vendor: string;
          project?: string;
          name: string;
          clear?: boolean;
        }
      | {
          vendor: string;
          project?: string;
          clear: boolean;
        };
    CredentialListResult: {
      credentials: {
        vendor: string;
        name: string;
        /** @enum {string} */
        kind: 'api_key' | 'oauth';
      }[];
      defaults: {
        vendor: string;
        projectKey: string | null;
        name: string;
        setBy: string;
        setAt: string;
        projectName: string | null;
        missing: boolean;
      }[];
    };
    OperatorWhoamiResult: {
      by:
        | {
            /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
            declared: string;
          }
        | {
            /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
            userId: string;
          }
        | null;
      /**
       * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
       * @enum {string|null}
       */
      byProof: 'token' | 'declared' | null;
      /** @enum {string|null} */
      role: 'operator' | 'admin' | 'member' | null;
      mayAdmin: boolean;
      person?: {
        name: string | null;
        email: string | null;
      };
    };
    OperatorWhoamiRefusalError: {
      error: string;
      refusal: components['schemas']['OperatorWhoamiRefusal'];
    };
    OperatorWhoamiRefusal: {
      /** @enum {string} */
      code: 'input_invalid';
      message: string;
    };
    OperatorTokenCreateResult: {
      token: {
        id: string;
        name: string;
        createdAt: string;
        token: string;
      };
    };
    OperatorTokenRefusalError: {
      error: string;
      refusal: components['schemas']['OperatorTokenRefusal'];
    };
    OperatorTokenRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'surface_unsupported';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_token';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    OperatorTokenCreateInput: {
      name: string;
    };
    OperatorTokenListResult: {
      tokens: {
        id: string;
        name: string;
        createdAt: string;
      }[];
    };
    OperatorTokenRevokeResult: {
      id: string;
    };
    OperatorTokenRevokeInput: {
      /** Format: uuid */
      id: string;
    };
    OauthGrantListResult: {
      grants: {
        userId: string;
        userName: string;
        clientId: string;
        clientName: string | null;
        scopes: string[];
        createdAt: string;
        lastIssuedAt: string | null;
      }[];
    };
    OauthGrantRefusalError: {
      error: string;
      refusal: components['schemas']['OauthGrantRefusal'];
    };
    OauthGrantRefusal:
      | {
          /** @enum {string} */
          code: 'not_permitted';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'unknown_grant';
          message: string;
        }
      | {
          /** @enum {string} */
          code: 'input_invalid';
          message: string;
        };
    OauthGrantRevokeResult: {
      clientId: string;
      userId: string;
    };
    OauthGrantRevokeInput: {
      clientId: string;
      userId: string;
    };
    ItemRead: {
      item: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      project: {
        id: string;
        name: string;
      } | null;
      standing: {
        runId: string | null;
        /** @enum {string} */
        state: 'running' | 'waiting' | 'queued' | 'failed' | 'stopped' | 'done' | 'resting';
        pack: string | null;
      };
      runs: {
        id: string;
        workflow: string;
        pack: {
          key: string;
          workflow: string;
        } | null;
        /** @enum {string} */
        status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
        outcome: string | null;
        /** Format: date-time */
        startedAt: string;
        /** Format: date-time */
        completedAt: string | null;
        cancelledByNode: {
          nodeId: string;
          reason: string;
        } | null;
        observes: boolean;
        cause:
          | {
              /** @enum {string} */
              kind: 'run_ended';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_failed';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'asks_settled';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_fired';
              runId: string;
              node: string | null;
            }
          | {
              /** @enum {string} */
              kind: 'restart';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'operator_start';
            }
          | {
              /** @enum {string} */
              kind: 'timer';
              receiptId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'receipt';
              receiptId: string;
              sourceInstanceId: string;
            }
          | null;
        awaitingExecution: {
          requestId: string;
          hostId: string;
          /** @enum {string} */
          state: 'starting' | 'unowned' | 'unknown';
          executor: {
            host: string;
            pid: number;
            uid?: number;
          } | null;
        } | null;
        startLimit: string | null;
        spend: {
          usd: number | null;
          inputTokens: number | null;
          outputTokens: number | null;
          coverage: {
            usd: {
              /** @enum {string} */
              state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
              recordedNodes: number;
              expectedNodes: number | null;
              gaps: {
                path?: string;
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete'
                  | 'run_not_ended'
                  | 'history_unavailable'
                  | 'history_absent'
                  | 'record_unreadable'
                  | 'measurement_source_absent'
                  | 'node_kind_unavailable'
                  | 'unfinished_execution'
                  | 'total_unavailable'
                  | 'total_invalid'
                  | 'total_mismatch'
                  | 'scope_unattributed'
                  | 'child_unavailable'
                  | 'child_usage_mismatch'
                  | 'child_cycle'
                  | 'partial_measurement';
                runId?: string;
              }[];
            };
            inputTokens: {
              /** @enum {string} */
              state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
              recordedNodes: number;
              expectedNodes: number | null;
              gaps: {
                path?: string;
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete'
                  | 'run_not_ended'
                  | 'history_unavailable'
                  | 'history_absent'
                  | 'record_unreadable'
                  | 'measurement_source_absent'
                  | 'node_kind_unavailable'
                  | 'unfinished_execution'
                  | 'total_unavailable'
                  | 'total_invalid'
                  | 'total_mismatch'
                  | 'scope_unattributed'
                  | 'child_unavailable'
                  | 'child_usage_mismatch'
                  | 'child_cycle'
                  | 'partial_measurement';
                runId?: string;
              }[];
            };
            outputTokens: {
              /** @enum {string} */
              state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
              recordedNodes: number;
              expectedNodes: number | null;
              gaps: {
                path?: string;
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete'
                  | 'run_not_ended'
                  | 'history_unavailable'
                  | 'history_absent'
                  | 'record_unreadable'
                  | 'measurement_source_absent'
                  | 'node_kind_unavailable'
                  | 'unfinished_execution'
                  | 'total_unavailable'
                  | 'total_invalid'
                  | 'total_mismatch'
                  | 'scope_unattributed'
                  | 'child_unavailable'
                  | 'child_usage_mismatch'
                  | 'child_cycle'
                  | 'partial_measurement';
                runId?: string;
              }[];
            };
          };
        };
        heldBehind: {
          runId: string;
          workflow: string;
          /** @enum {string} */
          status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          /** @enum {string|null} */
          owner: 'reachable' | 'unreachable' | 'unknown' | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
        } | null;
        capacityWait?: {
          since: string;
          slot: {
            resource: string;
            limit: number;
            /** @enum {string} */
            source: 'install_config' | 'start';
            holders: {
              runId: string;
              workflowName: string | null;
            }[];
            waiters: {
              runId: string;
              workflowName: string | null;
              since: string;
            }[];
            queued: {
              requestId: string;
              hostId: string;
              workflowName: string | null;
            }[];
          };
          ahead: {
            runId: string;
            workflowName: string | null;
            since: string;
          } | null;
          runHolds: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          }[];
        } | null;
        operatorPause: {
          /** @enum {string} */
          state: 'requested' | 'paused';
          requested: {
            /** Format: date-time */
            at: string;
            via: string;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
          };
          /** Format: date-time */
          pausedAt: string | null;
        } | null;
        hasResult: boolean;
        resultCommit: string | null;
        changeSize: {
          base: string;
          commit: string;
          files: number;
          added: number;
          removed: number;
        } | null;
        prHead: {
          pr: {
            repo: {
              host: string;
              path: string;
              /** @enum {boolean} */
              hostClaim?: true;
              claimHost?: string;
            };
            number: number;
          };
          commit: string;
          ref: string;
        } | null;
        handOffIncomplete?: {
          file: string;
          reason: string;
          fix: string;
        }[];
        stopRecord?: {
          limit?: {
            name: string;
            starts: number;
            granted: number;
            used: number;
            bindingId: string;
            workflow: string;
            receiptId?: string;
            startId?: string;
          };
          refused?: {
            startId?: string;
            receiptId: string;
            bindingId: string;
            workflow: string;
            reason: string;
            refusedAt: string;
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            problem?: string;
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            retryable?: boolean;
          }[];
        };
      }[];
      queued: {
        requestId: string;
        workflow: string | null;
        /** @enum {string} */
        role: 'step' | 'observer';
        resource: string;
        hostId: string;
        /** Format: date-time */
        queuedAt: string;
        ahead: number;
        blockedBy: string | null;
        heldBehind: {
          runId: string;
          workflow: string;
          /** @enum {string} */
          status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          /** @enum {string|null} */
          owner: 'reachable' | 'unreachable' | 'unknown' | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
        } | null;
        waitsForRunLimit: boolean;
        movesItem: boolean;
      }[];
      skipped: {
        requestId: string;
        workflow: string | null;
        resource: string;
        heldBehind: {
          runId: string;
          workflow: string;
          /** @enum {string} */
          status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          /** @enum {string|null} */
          owner: 'reachable' | 'unreachable' | 'unknown' | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
        } | null;
      }[];
      withdrawn: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        workflow: string | null;
        receivedAt: string;
      }[];
      holds: {
        id: string;
        target:
          | {
              /** @enum {string} */
              scope: 'install';
            }
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'run';
              runId: string;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        setId: string | null;
        until:
          | {
              /** @enum {string} */
              kind: 'item_landed';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'pull_request_merged';
              pullRequest: string;
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'unreadable';
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | null;
      }[];
      held: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        receivedAt: string;
        problem: string | null;
        retry: {
          attempts: number;
          at: string;
        } | null;
      }[];
      preparing: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        ownerId: string;
        claimedAt: string;
      }[];
      runLimit: {
        limit: number;
        live: number;
      } | null;
      startLimits: {
        name: string;
        starts: number;
        resetOn: string | null;
        since: string | null;
        granted: number;
        used: number;
        left: number;
        bindings:
          | {
              bindingId: string;
              workflow: string;
              runEnded: {
                workflowName: string;
                outcome: string;
              } | null;
            }[]
          | null;
      }[];
      waits: {
        event: string;
        /** @description The exact value the event will carry, e.g. the full commit id of the change's head; only an event with this value meets the wait. Or { branch: <name> } to wait until that branch has settled green; since_commit says which commits count. */
        about:
          | string
          | {
              /** @description The branch's short name, such as 'dev', not 'refs/heads/dev'. */
              branch: string;
            };
        subject: {
          /**
           * @description 'pr' for a pull request, 'issue' for an issue.
           * @enum {string}
           */
          kind: 'pr' | 'issue';
          /** @description The number of the pull request or issue on the forge. */
          number: number;
        } | null;
        sinceCommit: string | null;
        workflow: string;
        runId: string;
        /** Format: date-time */
        waitingSince: string;
        /** Format: date-time */
        deadline: string;
        overdue: boolean;
      }[];
      questions: components['schemas']['AttentionQueueItem'][];
      answers: (
        | {
            /** @enum {string} */
            kind: 'attention';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            answer:
              | {
                  decisions: string[];
                  text: string;
                }
              | {
                  decision: string;
                  text: string;
                }
              | {
                  text: string;
                }
              | null;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'gate';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            decision: string | null;
            text: string | null;
          }
        | {
            /** @enum {string} */
            kind: 'ruling';
            id: string;
            text: string;
            /** Format: date-time */
            at: string;
            via: string;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
            withdrawn: {
              /** Format: date-time */
              at: string;
              via: string;
              by:
                | {
                    /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                    declared: string;
                  }
                | {
                    /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                    userId: string;
                  }
                | null;
              /**
               * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
               * @enum {string|null}
               */
              byProof: 'token' | 'declared' | null;
              fromRun: {
                runId: string;
                nodePath: string;
              } | null;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'ask';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            ref: string;
            question: string;
            name?: string;
            answer:
              | {
                  decisions: string[];
                  text: string;
                }
              | {
                  decision: string;
                  text: string;
                }
              | {
                  text: string;
                }
              | null;
            chosen: {
              id: string;
              does: string;
            } | null;
            withdrawn: boolean;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'asks_settled';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            answered: number;
            withdrawn: number;
          }
      )[];
      links: {
        id: string;
        /** @enum {string} */
        kind: 'depends_on' | 'part_of' | 'duplicate_of';
        /** @enum {string} */
        direction: 'outgoing' | 'incoming';
        other: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
        ended: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        } | null;
      }[];
      merged: {
        change: string;
        commit: string | null;
        /** Format: date-time */
        at: string;
        /** Format: date-time */
        recordedAt: string;
        via: string;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      } | null;
      /** @description The item's current pull request, as Archon recorded it; a later run on the item may have opened it. `number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: the forge was not asked. Null when no pull request is recorded for the item. */
      pullRequest: {
        url: string;
        number: number | null;
        merged: boolean;
      } | null;
      landing: {
        branch: string;
        from:
          | {
              /** @enum {string} */
              kind: 'own';
            }
          | {
              /** @enum {string} */
              kind: 'part_of';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
            };
      } | null;
      runConfig: {
        source: {
          /** @enum {string} */
          kind: 'cli' | 'http';
          label: string;
        };
        keys: string[];
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      } | null;
      priority: {
        own: boolean;
        inheritedFrom: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        }[];
      } | null;
      ended: {
        /** @enum {string} */
        kind: 'ended';
        id: string;
        reason: string;
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      } | null;
      workOrder: {
        /** @enum {string} */
        state: 'open' | 'done' | 'unknown';
        members: {
          item: {
            id: string;
            projectKey: string;
            key: string;
            title?: string | null;
          };
          /** @enum {string} */
          state: 'open' | 'merged' | 'ended' | 'done' | 'unknown';
        }[];
      } | null;
      dependsOn: {
        item: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        /** @enum {string} */
        state: 'open' | 'merged' | 'ended' | 'done' | 'unknown';
      }[];
      degraded: (
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'run_unreadable';
            runId?: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'ruling_unreadable';
            rulingId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'merge_unreadable';
            itemId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'link_unreadable';
            linkId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'landing_unresolved';
            message: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'run_config_unreadable';
            itemId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'end_unreadable';
            endId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'member_unreadable';
            member: {
              id: string;
              projectKey: string;
              key: string;
              title?: string | null;
            };
            report:
              | {
                  /** @enum {string} */
                  type: 'degraded';
                  /** @enum {string} */
                  reason: 'merge_unreadable';
                  itemId: string;
                }
              | {
                  /** @enum {string} */
                  type: 'degraded';
                  /** @enum {string} */
                  reason: 'end_unreadable';
                  endId: string;
                }
              | {
                  /** @enum {string} */
                  type: 'degraded';
                  /** @enum {string} */
                  reason: 'link_unreadable';
                  linkId: string;
                };
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'held_start_unplaced';
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            workflow: string | null;
            message: string;
          }
      )[];
      spend: {
        usd: number | null;
        inputTokens: number | null;
        outputTokens: number | null;
        coverage: {
          usd: {
            /** @enum {string} */
            state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
            recordedNodes: number;
            expectedNodes: number | null;
            gaps: {
              path?: string;
              /** @enum {string} */
              reason:
                | 'unsupported'
                | 'not_reported'
                | 'unknown'
                | 'not_applicable'
                | 'invalid'
                | 'incomplete'
                | 'run_not_ended'
                | 'history_unavailable'
                | 'history_absent'
                | 'record_unreadable'
                | 'measurement_source_absent'
                | 'node_kind_unavailable'
                | 'unfinished_execution'
                | 'total_unavailable'
                | 'total_invalid'
                | 'total_mismatch'
                | 'scope_unattributed'
                | 'child_unavailable'
                | 'child_usage_mismatch'
                | 'child_cycle'
                | 'partial_measurement';
              runId?: string;
            }[];
          };
          inputTokens: {
            /** @enum {string} */
            state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
            recordedNodes: number;
            expectedNodes: number | null;
            gaps: {
              path?: string;
              /** @enum {string} */
              reason:
                | 'unsupported'
                | 'not_reported'
                | 'unknown'
                | 'not_applicable'
                | 'invalid'
                | 'incomplete'
                | 'run_not_ended'
                | 'history_unavailable'
                | 'history_absent'
                | 'record_unreadable'
                | 'measurement_source_absent'
                | 'node_kind_unavailable'
                | 'unfinished_execution'
                | 'total_unavailable'
                | 'total_invalid'
                | 'total_mismatch'
                | 'scope_unattributed'
                | 'child_unavailable'
                | 'child_usage_mismatch'
                | 'child_cycle'
                | 'partial_measurement';
              runId?: string;
            }[];
          };
          outputTokens: {
            /** @enum {string} */
            state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
            recordedNodes: number;
            expectedNodes: number | null;
            gaps: {
              path?: string;
              /** @enum {string} */
              reason:
                | 'unsupported'
                | 'not_reported'
                | 'unknown'
                | 'not_applicable'
                | 'invalid'
                | 'incomplete'
                | 'run_not_ended'
                | 'history_unavailable'
                | 'history_absent'
                | 'record_unreadable'
                | 'measurement_source_absent'
                | 'node_kind_unavailable'
                | 'unfinished_execution'
                | 'total_unavailable'
                | 'total_invalid'
                | 'total_mismatch'
                | 'scope_unattributed'
                | 'child_unavailable'
                | 'child_usage_mismatch'
                | 'child_cycle'
                | 'partial_measurement';
              runId?: string;
            }[];
          };
        };
      };
    };
    ItemWindow: {
      window: {
        /** Format: date-time */
        since: string;
        /** Format: date-time */
        until: string;
      };
      items: components['schemas']['WindowItem'][];
      next: string | null;
      totals: {
        running: number;
        waiting: number;
        queued: number;
        failed: number;
        stopped: number;
        done: number;
        resting: number;
      } | null;
    };
    WindowItem: {
      item: {
        id: string;
        projectKey: string;
        key: string;
        title?: string | null;
      };
      project: {
        id: string;
        name: string;
      } | null;
      standing: {
        runId: string | null;
        /** @enum {string} */
        state: 'running' | 'waiting' | 'queued' | 'failed' | 'stopped' | 'done' | 'resting';
        pack: string | null;
      };
      runs: {
        id: string;
        workflow: string;
        pack: {
          key: string;
          workflow: string;
        } | null;
        /** @enum {string} */
        status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
        outcome: string | null;
        /** Format: date-time */
        startedAt: string;
        /** Format: date-time */
        completedAt: string | null;
        cancelledByNode: {
          nodeId: string;
          reason: string;
        } | null;
        observes: boolean;
        cause:
          | {
              /** @enum {string} */
              kind: 'run_ended';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_failed';
              runId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'asks_settled';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'run_fired';
              runId: string;
              node: string | null;
            }
          | {
              /** @enum {string} */
              kind: 'restart';
              runId: string;
            }
          | {
              /** @enum {string} */
              kind: 'operator_start';
            }
          | {
              /** @enum {string} */
              kind: 'timer';
              receiptId: string;
              sourceInstanceId: string;
            }
          | {
              /** @enum {string} */
              kind: 'receipt';
              receiptId: string;
              sourceInstanceId: string;
            }
          | null;
        awaitingExecution: {
          requestId: string;
          hostId: string;
          /** @enum {string} */
          state: 'starting' | 'unowned' | 'unknown';
          executor: {
            host: string;
            pid: number;
            uid?: number;
          } | null;
        } | null;
        startLimit: string | null;
        spend: {
          usd: number | null;
          inputTokens: number | null;
          outputTokens: number | null;
        };
        heldBehind: {
          runId: string;
          workflow: string;
          /** @enum {string} */
          status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          /** @enum {string|null} */
          owner: 'reachable' | 'unreachable' | 'unknown' | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
        } | null;
        capacityWait?: {
          since: string;
          slot: {
            resource: string;
            limit: number;
            /** @enum {string} */
            source: 'install_config' | 'start';
            holders: {
              runId: string;
              workflowName: string | null;
            }[];
            waiters: {
              runId: string;
              workflowName: string | null;
              since: string;
            }[];
            queued: {
              requestId: string;
              hostId: string;
              workflowName: string | null;
            }[];
          };
          ahead: {
            runId: string;
            workflowName: string | null;
            since: string;
          } | null;
          runHolds: {
            id: string;
            target:
              | {
                  /** @enum {string} */
                  scope: 'install';
                }
              | {
                  /** @enum {string} */
                  scope: 'project';
                  projectKey: string;
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'item';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  project: {
                    id: string;
                    name: string;
                  } | null;
                }
              | {
                  /** @enum {string} */
                  scope: 'run';
                  runId: string;
                };
            setBy: string;
            /** Format: date-time */
            setAt: string;
            reason: string | null;
            setId: string | null;
            until:
              | {
                  /** @enum {string} */
                  kind: 'item_landed';
                  item: {
                    id: string;
                    projectKey: string;
                    key: string;
                    title?: string | null;
                  };
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'pull_request_merged';
                  pullRequest: string;
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'unreadable';
                  read: {
                    /** @enum {string} */
                    answer: 'not_yet' | 'met' | 'cannot';
                    why: string;
                    /** Format: date-time */
                    at: string;
                  };
                }
              | null;
          }[];
        } | null;
        operatorPause: {
          /** @enum {string} */
          state: 'requested' | 'paused';
          requested: {
            /** Format: date-time */
            at: string;
            via: string;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
          };
          /** Format: date-time */
          pausedAt: string | null;
        } | null;
        hasResult: boolean;
        resultCommit: string | null;
        changeSize: {
          base: string;
          commit: string;
          files: number;
          added: number;
          removed: number;
        } | null;
        prHead: {
          pr: {
            repo: {
              host: string;
              path: string;
              /** @enum {boolean} */
              hostClaim?: true;
              claimHost?: string;
            };
            number: number;
          };
          commit: string;
          ref: string;
        } | null;
        handOffIncomplete?: {
          file: string;
          reason: string;
          fix: string;
        }[];
        stopRecord?: {
          limit?: {
            name: string;
            starts: number;
            granted: number;
            used: number;
            bindingId: string;
            workflow: string;
            receiptId?: string;
            startId?: string;
          };
          refused?: {
            startId?: string;
            receiptId: string;
            bindingId: string;
            workflow: string;
            reason: string;
            refusedAt: string;
            fileSetting?: {
              setting: string;
              path: string;
              /** @enum {string} */
              origin: 'supplied' | 'project' | 'workflow_default' | 'pack_default';
              settingsFile?: string;
            };
            checkoutHeld?: {
              runId: string;
              /** @enum {string} */
              waitingFor?: 'preparation' | 'capacity' | 'asks' | 'waits';
              itemKey?: string;
              requestId?: string;
            };
            problem?: string;
            binding?: {
              file: string;
              reason: string;
              fix: string;
            };
            route?:
              | {
                  /** @enum {string} */
                  kind: 'redeliver';
                  deliveryId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'resend';
                  messageId: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'readd_label';
                  label: string;
                }
              | {
                  /** @enum {string} */
                  kind: 'wake';
                };
            retryable?: boolean;
          }[];
        };
      }[];
      queued: {
        requestId: string;
        workflow: string | null;
        /** @enum {string} */
        role: 'step' | 'observer';
        resource: string;
        hostId: string;
        /** Format: date-time */
        queuedAt: string;
        ahead: number;
        blockedBy: string | null;
        heldBehind: {
          runId: string;
          workflow: string;
          /** @enum {string} */
          status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          /** @enum {string|null} */
          owner: 'reachable' | 'unreachable' | 'unknown' | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
        } | null;
        waitsForRunLimit: boolean;
        movesItem: boolean;
      }[];
      skipped: {
        requestId: string;
        workflow: string | null;
        resource: string;
        heldBehind: {
          runId: string;
          workflow: string;
          /** @enum {string} */
          status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          /** @enum {string|null} */
          owner: 'reachable' | 'unreachable' | 'unknown' | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
        } | null;
      }[];
      withdrawn: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        workflow: string | null;
        receivedAt: string;
      }[];
      holds: {
        id: string;
        target:
          | {
              /** @enum {string} */
              scope: 'install';
            }
          | {
              /** @enum {string} */
              scope: 'project';
              projectKey: string;
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'item';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              project: {
                id: string;
                name: string;
              } | null;
            }
          | {
              /** @enum {string} */
              scope: 'run';
              runId: string;
            };
        setBy: string;
        /** Format: date-time */
        setAt: string;
        reason: string | null;
        setId: string | null;
        until:
          | {
              /** @enum {string} */
              kind: 'item_landed';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'pull_request_merged';
              pullRequest: string;
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | {
              /** @enum {string} */
              kind: 'unreadable';
              read: {
                /** @enum {string} */
                answer: 'not_yet' | 'met' | 'cannot';
                why: string;
                /** Format: date-time */
                at: string;
              };
            }
          | null;
      }[];
      held: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        receivedAt: string;
        problem: string | null;
        retry: {
          attempts: number;
          at: string;
        } | null;
      }[];
      preparing: {
        /** @description The start's id, which its run has too; null for one an older version recorded */
        startId: string | null;
        receiptId: string;
        bindingId: string;
        hostId: string | null;
        workflow: string | null;
        ownerId: string;
        claimedAt: string;
      }[];
      runLimit: {
        limit: number;
        live: number;
      } | null;
      startLimits: {
        name: string;
        starts: number;
        resetOn: string | null;
        since: string | null;
        granted: number;
        used: number;
        left: number;
        bindings:
          | {
              bindingId: string;
              workflow: string;
              runEnded: {
                workflowName: string;
                outcome: string;
              } | null;
            }[]
          | null;
      }[];
      waits: {
        event: string;
        /** @description The exact value the event will carry, e.g. the full commit id of the change's head; only an event with this value meets the wait. Or { branch: <name> } to wait until that branch has settled green; since_commit says which commits count. */
        about:
          | string
          | {
              /** @description The branch's short name, such as 'dev', not 'refs/heads/dev'. */
              branch: string;
            };
        subject: {
          /**
           * @description 'pr' for a pull request, 'issue' for an issue.
           * @enum {string}
           */
          kind: 'pr' | 'issue';
          /** @description The number of the pull request or issue on the forge. */
          number: number;
        } | null;
        sinceCommit: string | null;
        workflow: string;
        runId: string;
        /** Format: date-time */
        waitingSince: string;
        /** Format: date-time */
        deadline: string;
        overdue: boolean;
      }[];
      questions: components['schemas']['AttentionQueueItem'][];
      answers: (
        | {
            /** @enum {string} */
            kind: 'attention';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            answer:
              | {
                  decisions: string[];
                  text: string;
                }
              | {
                  decision: string;
                  text: string;
                }
              | {
                  text: string;
                }
              | null;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'gate';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            decision: string | null;
            text: string | null;
          }
        | {
            /** @enum {string} */
            kind: 'ruling';
            id: string;
            text: string;
            /** Format: date-time */
            at: string;
            via: string;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
            withdrawn: {
              /** Format: date-time */
              at: string;
              via: string;
              by:
                | {
                    /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                    declared: string;
                  }
                | {
                    /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                    userId: string;
                  }
                | null;
              /**
               * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
               * @enum {string|null}
               */
              byProof: 'token' | 'declared' | null;
              fromRun: {
                runId: string;
                nodePath: string;
              } | null;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'ask';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            ref: string;
            question: string;
            name?: string;
            answer:
              | {
                  decisions: string[];
                  text: string;
                }
              | {
                  decision: string;
                  text: string;
                }
              | {
                  text: string;
                }
              | null;
            chosen: {
              id: string;
              does: string;
            } | null;
            withdrawn: boolean;
            by:
              | {
                  /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                  declared: string;
                }
              | {
                  /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                  userId: string;
                }
              | null;
            /**
             * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
             * @enum {string|null}
             */
            byProof: 'token' | 'declared' | null;
            fromRun: {
              runId: string;
              nodePath: string;
            } | null;
          }
        | {
            /** @enum {string} */
            kind: 'asks_settled';
            runId: string;
            node: string | null;
            occurrence: string | null;
            at: string;
            via: string | null;
            answered: number;
            withdrawn: number;
          }
      )[];
      links: {
        id: string;
        /** @enum {string} */
        kind: 'depends_on' | 'part_of' | 'duplicate_of';
        /** @enum {string} */
        direction: 'outgoing' | 'incoming';
        other: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
        ended: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        } | null;
      }[];
      merged: {
        change: string;
        commit: string | null;
        /** Format: date-time */
        at: string;
        /** Format: date-time */
        recordedAt: string;
        via: string;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      } | null;
      /** @description The item's current pull request, as Archon recorded it; a later run on the item may have opened it. `number` is null when none was recorded with it. `merged: false` means that no merge of it is recorded: the forge was not asked. Null when no pull request is recorded for the item. */
      pullRequest: {
        url: string;
        number: number | null;
        merged: boolean;
      } | null;
      landing: {
        branch: string;
        from:
          | {
              /** @enum {string} */
              kind: 'own';
            }
          | {
              /** @enum {string} */
              kind: 'part_of';
              item: {
                id: string;
                projectKey: string;
                key: string;
                title?: string | null;
              };
            };
      } | null;
      runConfig: {
        source: {
          /** @enum {string} */
          kind: 'cli' | 'http';
          label: string;
        };
        keys: string[];
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      } | null;
      priority: {
        own: boolean;
        inheritedFrom: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        }[];
      } | null;
      ended: {
        /** @enum {string} */
        kind: 'ended';
        id: string;
        reason: string;
        /** Format: date-time */
        at: string;
        via: string;
        by:
          | {
              /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
              declared: string;
            }
          | {
              /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
              userId: string;
            }
          | null;
        /**
         * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
         * @enum {string|null}
         */
        byProof: 'token' | 'declared' | null;
        fromRun: {
          runId: string;
          nodePath: string;
        } | null;
      } | null;
      workOrder: {
        /** @enum {string} */
        state: 'open' | 'done' | 'unknown';
        members: {
          item: {
            id: string;
            projectKey: string;
            key: string;
            title?: string | null;
          };
          /** @enum {string} */
          state: 'open' | 'merged' | 'ended' | 'done' | 'unknown';
        }[];
      } | null;
      dependsOn: {
        item: {
          id: string;
          projectKey: string;
          key: string;
          title?: string | null;
        };
        /** @enum {string} */
        state: 'open' | 'merged' | 'ended' | 'done' | 'unknown';
      }[];
      degraded: (
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'run_unreadable';
            runId?: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'ruling_unreadable';
            rulingId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'merge_unreadable';
            itemId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'link_unreadable';
            linkId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'landing_unresolved';
            message: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'run_config_unreadable';
            itemId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'end_unreadable';
            endId: string;
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'member_unreadable';
            member: {
              id: string;
              projectKey: string;
              key: string;
              title?: string | null;
            };
            report:
              | {
                  /** @enum {string} */
                  type: 'degraded';
                  /** @enum {string} */
                  reason: 'merge_unreadable';
                  itemId: string;
                }
              | {
                  /** @enum {string} */
                  type: 'degraded';
                  /** @enum {string} */
                  reason: 'end_unreadable';
                  endId: string;
                }
              | {
                  /** @enum {string} */
                  type: 'degraded';
                  /** @enum {string} */
                  reason: 'link_unreadable';
                  linkId: string;
                };
          }
        | {
            /** @enum {string} */
            type: 'degraded';
            /** @enum {string} */
            reason: 'held_start_unplaced';
            /** @description The start's id, which its run has too; null for one an older version recorded */
            startId: string | null;
            receiptId: string;
            workflow: string | null;
            message: string;
          }
      )[];
    };
    AttentionStreamLine: (
      | {
          /** @enum {string} */
          type: 'attention';
          cursor: string;
          snapshot: boolean;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          workflow: string | null;
          parentRunId: string | null;
          item: components['schemas']['AttentionQueueItem'];
        }
      | {
          /** @enum {string} */
          type: 'resolved';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          ref: string;
          runId?: string;
          workflow: string | null;
          parentRunId: string | null;
          occurrence: string | null;
          /** @enum {string} */
          reason: 'answered';
          answeredVia: string | null;
          answeredBy:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          answeredByProof: 'token' | 'declared' | null;
          answeredFromRun: {
            runId: string;
            nodePath: string;
          } | null;
          answeredAt: string | null;
        }
      | {
          /** @enum {string} */
          type: 'resolved';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          ref: string;
          runId?: string;
          workflow: string | null;
          parentRunId: string | null;
          occurrence: string | null;
          /** @enum {string} */
          reason: 'withdrawn';
        }
      | {
          /** @enum {string} */
          type: 'resolved';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          ref: string;
          runId?: string;
          workflow: string | null;
          parentRunId: string | null;
          occurrence: string | null;
          /** @enum {string} */
          reason: 'replaced';
          replacedByRunId: string;
        }
      | {
          /** @enum {string} */
          type: 'resolved';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          ref: string;
          runId?: string;
          workflow: string | null;
          parentRunId: string | null;
          occurrence: string | null;
          /** @enum {string} */
          reason: 'no_longer_listed';
        }
      | {
          /** @enum {string} */
          type: 'unmatched';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          ref: string;
          runId?: string;
          workflow: string | null;
          parentRunId: string | null;
          occurrence: string;
          revision: number;
        }
      | {
          /** @enum {string} */
          type: 'terminal';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          runId: string;
          workflow: string | null;
          parentRunId: string | null;
          /** @enum {string} */
          status: 'completed' | 'failed' | 'cancelled';
          outcome: string | null;
          cause: {
            node: string;
            /** @enum {string|null} */
            errorClass:
              | 'fatal'
              | 'transient'
              | 'unknown'
              | 'rate_limited'
              | 'overloaded'
              | 'timeout'
              | 'exec_failed'
              | 'output_contract'
              | 'schema_unmet'
              | 'max_iterations'
              | 'child_failed'
              | 'cancelled'
              | 'config'
              | 'outcome_unknown'
              | null;
          } | null;
          reason?: string[];
        }
      | {
          /** @enum {string} */
          type: 'resumed';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          runId: string;
          workflow: string | null;
          parentRunId: string | null;
          /** @enum {string} */
          status: 'running';
        }
      | {
          /** @enum {string} */
          type: 'notice';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          runId: string;
          workflow: string | null;
          parentRunId: string | null;
          at: string;
          text: string;
          labels: {
            [key: string]: string;
          };
          node: string | null;
        }
      | {
          /** @enum {string} */
          type: 'owner_lost';
          cursor: string;
          project: {
            key: string;
            codebaseId: string | null;
            name: string;
          } | null;
          runId: string;
          workflow: string | null;
          parentRunId: string | null;
          /** @enum {string} */
          observedStatus: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
          item?: string | null;
          stopRequested?: {
            /** Format: date-time */
            at: string;
            by: string | null;
            /** @enum {boolean} */
            inherited?: true;
          };
          cause?: string;
          moves?: components['schemas']['RunMove'][];
        }
      | {
          /** @enum {string} */
          type: 'ready';
          cursor: string;
        }
      | {
          /** @enum {string} */
          type: 'bookmark';
          cursor: string;
        }
      | {
          /** @enum {string} */
          type: 'degraded';
          /** @enum {string} */
          reason: 'run_unreadable';
          cursor: string;
        }
      | {
          /** @enum {string} */
          type: 'degraded';
          /** @enum {string} */
          reason: 'not_reading';
          cursor?: string;
        }
      | {
          /** @enum {string} */
          type: 'reading';
          cursor: string;
        }
      | {
          /** @enum {string} */
          type: 'error';
          /** @enum {string} */
          error: 'cursor_invalid';
        }
    ) & {
      /** @enum {string} */
      needs: 'answer' | 'look' | 'nothing';
    };
    DashboardRunsResponse: {
      runs: components['schemas']['ListedWorkflowRun'][];
      total: number;
      counts: {
        all: number;
        running: number;
        completed: number;
        failed: number;
        cancelled: number;
        pending: number;
        paused: number;
      };
    };
    ListedWorkflowRun: components['schemas']['DashboardWorkflowRunSummary'] & {
      start_origin: components['schemas']['RunStartOrigin'];
    };
    WorkflowRunMetadataSummary: {
      tool_call_attention?: {
        streamId: string;
        nodeId: string;
        provider: string;
        toolCallId: string;
        name: string;
        title?: string;
        /** Format: date-time */
        startedAt: string;
        /** Format: date-time */
        lastProgressAt: string;
        /** Format: date-time */
        raisedAt: string;
        thresholdMs: number;
      }[];
      wait?: components['schemas']['WorkflowWaitContext'];
      stop_reason?: components['schemas']['RunStopReason'];
      /** @description The stored record of a cancel, which an ended run may keep. Read `stop_request` to know whether the run is stopping. */
      stop_requested?: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      };
      cancelled_by_node?: components['schemas']['CancelledByNodeMetadata'];
      start_wait?: components['schemas']['StartWait'];
      total_cost_usd?: number;
    } & {
      [key: string]: unknown;
    };
    RunStartOrigin: {
      bindingId: string;
      cause: components['schemas']['StartCause'] | null;
      text: string;
    } | null;
    DashboardWorkflowRunSummary: {
      origin: {
        conversationId?: string;
        parentConversationId?: string;
        userId?: string;
      } | null;
      id: string;
      workflow_name: string;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      codebase_id: string | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      /** @enum {string|null} */
      outcome: 'succeeded' | 'failed' | null;
      completed_outcome: string | null;
      user_message: string;
      metadata: components['schemas']['WorkflowRunMetadataSummary'];
      started_at: string;
      active_phase_started_at: string | null;
      completed_at: string | null;
      last_activity_at: string | null;
      working_path: string | null;
      user_id: string | null;
      parent_run_id: string | null;
      adopted_from_run_id: string | null;
      output_root: string | null;
      checkout_baseline:
        | {
            /** @enum {string} */
            kind: 'git';
            /** Format: date-time */
            sampledAt: string;
            commit: string | null;
            tree: string | null;
            worktree:
              | {
                  /** @enum {string} */
                  status: 'clean';
                }
              | {
                  /** @enum {string} */
                  status: 'dirty';
                  /** @enum {string} */
                  content: 'complete' | 'incomplete';
                  staged: number;
                  unstaged: number;
                  untracked: number;
                  manifest: {
                    pointer: {
                      /** @enum {string} */
                      type: 'archon_artifact';
                      run_id: string;
                      path: string;
                    };
                    sha256: string;
                    entries: number;
                  };
                };
            cutFromCommit?: string;
          }
        | {
            /** @enum {string} */
            kind: 'not_git';
            /** Format: date-time */
            sampledAt: string;
          }
        | {
            /** @enum {string} */
            kind: 'unavailable';
            /** Format: date-time */
            sampledAt: string;
            /** @enum {string} */
            reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
          }
        | null;
      item_id: string | null;
      /** Format: date-time */
      files_retired_at: string | null;
      /** Format: date-time */
      owner_seen_at?: string | null;
      codebase_name: string | null;
      item_key: string | null;
      item_title: string | null;
      platform_type: string | null;
      worker_platform_id: string | null;
      parent_platform_id: string | null;
      active_nodes: string[];
      queued_nodes: {
        node_id: string;
        provider: string;
      }[];
      attention: components['schemas']['RunAttention'] | null;
      /** @description An operator's pause (`archon workflow pause`): `requested` while the run still runs the nodes, loop rounds and list items it had started and pauses once they finish, `paused` once it stopped, with who asked, through which surface and when. Null when the run is in neither. Derived from the run row; a resume ends it. */
      operator_pause: {
        /** @enum {string} */
        state: 'requested' | 'paused';
        requested: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        /** Format: date-time */
        pausedAt: string | null;
        /** @description Who asked and through which surface, in the words every Archon surface uses; the surface alone when nobody is named. For display: `requested` holds the fields. */
        who: string;
      } | null;
      /** @description Set while the run is stopping: it was asked to stop (`runCancel`, or `runAbandon` of a run above it) and its executor has not recorded it cancelled yet, with when and who asked. A stopping run may read running or paused; it asks nothing and takes no answer. Null otherwise. Derived from the run row; a resume ends it. */
      stop_request: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      } | null;
      /** @description The ref of the event wait the run is paused at: what `POST /api/wait/signal` and `archon workflow signal --ref` take. Null when the run is not paused at an event wait. Derived from the run row. */
      event_wait_ref: string | null;
      /**
       * @description Why the run cannot be resumed. Every read says what the run's record alone refuses: `files_retired` (retention retired its files), `source_unavailable` (it failed because its workflow source could not be used) or `no_checkout` (it has no checkout, as a run that failed before its checkout was prepared). `GET /api/workflows/runs/{runId}` gives a failed run the answer of `failed.resumeRefusal` on its attention item, which also covers a checkout that is gone and a resume that would only fail again; a list does not read that. Null when nothing read refuses one; a resume still checks the run's status, owner, waits and source.
       * @enum {string|null}
       */
      resume_refusal:
        | 'files_retired'
        | 'source_unavailable'
        | 'no_checkout'
        | 'checkout_released'
        | 'checkout_missing'
        | 'other_home'
        | 'source_home_unknown'
        | 'budget_refused'
        | 'max_iterations'
        | 'child_limit'
        | 'child_cancelled'
        | null;
      /** @description The outcome to show for the run: `succeeded` or `failed` for the boolean form, or a named outcome. A run completed by an Archon from before `completed_outcome` shows its `outcome`. Null for a run that did not complete or declared no outcome. Derived from the run row. */
      displayed_outcome: string | null;
      /**
       * @description What this server observes about the run's execution owner while its state needs one (running, paused after it was asked to stop, or paused on a sub-run that runs in its process), by the rule `archon workflow wait` uses for `owner_lost`: `reachable` (an owner answers), `unreachable` (the recorded owner is on this server's host and user and nothing answers; the stored status is unchanged and abandoning the run is the operator's call), `unknown` (this server cannot observe the owner: another host or user, no recorded owner, or no answer in time). Null when the run needs no owner now (an ordinary pause, a pending or ended run). Observed per request; never stored.
       * @enum {string|null}
       */
      owner_observation: 'reachable' | 'unreachable' | 'unknown' | null;
      progress: components['schemas']['RunProgress'];
    };
    ConversationProcessingResponse: {
      active: number;
      maxConcurrent: number;
      queuedTotal: number;
      activeConversations: {
        conversationId: string;
        acquiredAt: string;
        ageMs: number;
      }[];
      queuedConversations: {
        conversationId: string;
        queuedMessages: number;
        oldestEnqueuedAt: string;
        oldestAgeMs: number;
      }[];
    };
    WorkflowRunListResponse: {
      runs: components['schemas']['WorkflowRunSummary'][];
    };
    WorkflowRunSummary: {
      origin: {
        conversationId?: string;
        parentConversationId?: string;
        userId?: string;
      } | null;
      id: string;
      workflow_name: string;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      codebase_id: string | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      outcome: components['schemas']['WorkflowRunOutcome'];
      completed_outcome: string | null;
      user_message: string;
      metadata: components['schemas']['WorkflowRunMetadataSummary'];
      started_at: string;
      active_phase_started_at: string | null;
      completed_at: string | null;
      last_activity_at: string | null;
      working_path: string | null;
      user_id: string | null;
      parent_run_id: string | null;
      adopted_from_run_id: string | null;
      output_root: string | null;
      checkout_baseline:
        | {
            /** @enum {string} */
            kind: 'git';
            /** Format: date-time */
            sampledAt: string;
            commit: string | null;
            tree: string | null;
            worktree:
              | {
                  /** @enum {string} */
                  status: 'clean';
                }
              | {
                  /** @enum {string} */
                  status: 'dirty';
                  /** @enum {string} */
                  content: 'complete' | 'incomplete';
                  staged: number;
                  unstaged: number;
                  untracked: number;
                  manifest: {
                    pointer: {
                      /** @enum {string} */
                      type: 'archon_artifact';
                      run_id: string;
                      path: string;
                    };
                    sha256: string;
                    entries: number;
                  };
                };
            cutFromCommit?: string;
          }
        | {
            /** @enum {string} */
            kind: 'not_git';
            /** Format: date-time */
            sampledAt: string;
          }
        | {
            /** @enum {string} */
            kind: 'unavailable';
            /** Format: date-time */
            sampledAt: string;
            /** @enum {string} */
            reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
          }
        | null;
      item_id: string | null;
      /** Format: date-time */
      files_retired_at: string | null;
      /** Format: date-time */
      owner_seen_at?: string | null;
      attention: components['schemas']['RunAttention'] | null;
      /** @description An operator's pause (`archon workflow pause`): `requested` while the run still runs the nodes, loop rounds and list items it had started and pauses once they finish, `paused` once it stopped, with who asked, through which surface and when. Null when the run is in neither. Derived from the run row; a resume ends it. */
      operator_pause: {
        /** @enum {string} */
        state: 'requested' | 'paused';
        requested: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        /** Format: date-time */
        pausedAt: string | null;
        /** @description Who asked and through which surface, in the words every Archon surface uses; the surface alone when nobody is named. For display: `requested` holds the fields. */
        who: string;
      } | null;
      /** @description Set while the run is stopping: it was asked to stop (`runCancel`, or `runAbandon` of a run above it) and its executor has not recorded it cancelled yet, with when and who asked. A stopping run may read running or paused; it asks nothing and takes no answer. Null otherwise. Derived from the run row; a resume ends it. */
      stop_request: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      } | null;
      /** @description The ref of the event wait the run is paused at: what `POST /api/wait/signal` and `archon workflow signal --ref` take. Null when the run is not paused at an event wait. Derived from the run row. */
      event_wait_ref: string | null;
      /**
       * @description Why the run cannot be resumed. Every read says what the run's record alone refuses: `files_retired` (retention retired its files), `source_unavailable` (it failed because its workflow source could not be used) or `no_checkout` (it has no checkout, as a run that failed before its checkout was prepared). `GET /api/workflows/runs/{runId}` gives a failed run the answer of `failed.resumeRefusal` on its attention item, which also covers a checkout that is gone and a resume that would only fail again; a list does not read that. Null when nothing read refuses one; a resume still checks the run's status, owner, waits and source.
       * @enum {string|null}
       */
      resume_refusal:
        | 'files_retired'
        | 'source_unavailable'
        | 'no_checkout'
        | 'checkout_released'
        | 'checkout_missing'
        | 'other_home'
        | 'source_home_unknown'
        | 'budget_refused'
        | 'max_iterations'
        | 'child_limit'
        | 'child_cancelled'
        | null;
      /** @description The outcome to show for the run: `succeeded` or `failed` for the boolean form, or a named outcome. A run completed by an Archon from before `completed_outcome` shows its `outcome`. Null for a run that did not complete or declared no outcome. Derived from the run row. */
      displayed_outcome: string | null;
    };
    /** @enum {string|null} */
    WorkflowRunOutcome: 'succeeded' | 'failed' | null;
    /** @enum {string} */
    WorkflowRunStatus: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
    RunRecords: {
      records: components['schemas']['RunRecord'][];
      missing: string[];
      unreadable: {
        id: string;
        error: string;
      }[];
    };
    RunRecord: {
      id: string;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      /** Format: date-time */
      completed_at: string | null;
      returns?:
        | {
            /** @enum {string} */
            availability: 'available';
            node_id: string;
            value?: unknown;
          }
        | {
            /** @enum {string} */
            availability: 'unavailable';
            node_id: string | null;
            /** @enum {string} */
            reason:
              | 'not_declared'
              | 'graph_unavailable'
              | 'node_not_completed'
              | 'output_not_persisted';
          }
        | {
            /** @enum {string} */
            availability: 'truncated';
            node_id: string;
            spill_path: string | null;
            original_bytes: number | null;
          };
      node_outcomes: {
        run_id: string;
        first_failed_node: string | null;
        nodes: {
          node_id: string;
          /** @enum {string} */
          state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
          error?: string;
          /** @enum {string} */
          failure_kind?:
            | 'fatal'
            | 'transient'
            | 'unknown'
            | 'rate_limited'
            | 'overloaded'
            | 'timeout'
            | 'exec_failed'
            | 'output_contract'
            | 'schema_unmet'
            | 'max_iterations'
            | 'child_failed'
            | 'cancelled'
            | 'config'
            | 'outcome_unknown';
          /** @enum {string} */
          reason?:
            | 'prior_success'
            | 'when_condition'
            | 'when_condition_parse_error'
            | 'trigger_rule'
            | 'timeout';
          cause?:
            | {
                /** @enum {string} */
                kind: 'condition';
                expr: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'condition_parse_error';
                expr: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'timeout';
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'upstream_failed';
                origin: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'upstream_skipped';
                origin: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              };
          fan_out_outcome?: {
            tally: {
              total: number;
              completed: number;
              failed: number;
              not_started: number;
              cancelled_by_engine: number;
              cancelled_by_workflow: number;
              cancelled_out_of_band: number;
              cancelled_unattributed: number;
            };
            slots: (
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'completed';
                  child_run_id: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'failed';
                  child_run_id: string;
                  error?: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'not_started';
                  error: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome:
                    | 'cancelled_by_engine'
                    | 'cancelled_by_workflow'
                    | 'cancelled_out_of_band'
                    | 'cancelled_unattributed';
                  child_run_id: string;
                  /** @enum {string} */
                  cancel_reason?:
                    | 'approval_rejected'
                    | 'operator'
                    | 'halt_node'
                    | 'precondition_failed'
                    | 'conversation_reset'
                    | 'fan_out';
                  error?: string;
                }
            )[];
          };
          loop_group_path?: {
            groupId: string;
            iteration: number;
          }[];
          output?: unknown;
        }[];
      };
      loop_iterations: {
        group: string;
        iteration: number;
        max: number | null;
        completed: boolean;
      }[];
      running: string[];
    };
    WorkflowRunDetail: {
      run: components['schemas']['WorkflowRun'] & {
        /** @description The platform of the run's own conversation (`web`, `cli`, ...), the same value the dashboard listing serves. Null when the run has no conversation. */
        platform_type: string | null;
        worker_platform_id?: string;
        parent_platform_id?: string;
        conversation_platform_id: string | null;
        /**
         * @description What this server observes about the run's execution owner while its state needs one (running, paused after it was asked to stop, or paused on a sub-run that runs in its process), by the rule `archon workflow wait` uses for `owner_lost`: `reachable` (an owner answers), `unreachable` (the recorded owner is on this server's host and user and nothing answers; the stored status is unchanged and abandoning the run is the operator's call), `unknown` (this server cannot observe the owner: another host or user, no recorded owner, or no answer in time). Null when the run needs no owner now (an ordinary pause, a pending or ended run). Observed per request; never stored.
         * @enum {string|null}
         */
        owner_observation: 'reachable' | 'unreachable' | 'unknown' | null;
        /** @description The attention items this run itself holds, as `GET /api/runs/attention` serves them. They say what `attention`, the pause its row records, does not: that no host resumes the run, or that its owner is gone. Empty when it holds none; an item of a sub-run is on the sub-run. */
        attention_items: components['schemas']['AttentionQueueItem'][];
        terminal_record: {
          run_id: string;
          /** @enum {string} */
          status: 'completed' | 'failed' | 'cancelled';
          /** @enum {string|null} */
          outcome: 'succeeded' | 'failed' | null;
          completed_outcome?: string | null;
          error: string | null;
          first_failed_node: string | null;
          nodes: {
            node_id: string;
            /** @enum {string} */
            state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
            error?: string;
            /** @enum {string} */
            failure_kind?:
              | 'fatal'
              | 'transient'
              | 'unknown'
              | 'rate_limited'
              | 'overloaded'
              | 'timeout'
              | 'exec_failed'
              | 'output_contract'
              | 'schema_unmet'
              | 'max_iterations'
              | 'child_failed'
              | 'cancelled'
              | 'config'
              | 'outcome_unknown';
            /** @enum {string} */
            reason?:
              | 'prior_success'
              | 'when_condition'
              | 'when_condition_parse_error'
              | 'trigger_rule'
              | 'timeout';
            cause?:
              | {
                  /** @enum {string} */
                  kind: 'condition';
                  expr: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'condition_parse_error';
                  expr: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'timeout';
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'upstream_failed';
                  origin: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'upstream_skipped';
                  origin: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                };
            fan_out_outcome?: {
              tally: {
                total: number;
                completed: number;
                failed: number;
                not_started: number;
                cancelled_by_engine: number;
                cancelled_by_workflow: number;
                cancelled_out_of_band: number;
                cancelled_unattributed: number;
              };
              slots: (
                | {
                    index: number;
                    /** @enum {string} */
                    outcome: 'completed';
                    child_run_id: string;
                  }
                | {
                    index: number;
                    /** @enum {string} */
                    outcome: 'failed';
                    child_run_id: string;
                    error?: string;
                  }
                | {
                    index: number;
                    /** @enum {string} */
                    outcome: 'not_started';
                    error: string;
                  }
                | {
                    index: number;
                    /** @enum {string} */
                    outcome:
                      | 'cancelled_by_engine'
                      | 'cancelled_by_workflow'
                      | 'cancelled_out_of_band'
                      | 'cancelled_unattributed';
                    child_run_id: string;
                    /** @enum {string} */
                    cancel_reason?:
                      | 'approval_rejected'
                      | 'operator'
                      | 'halt_node'
                      | 'precondition_failed'
                      | 'conversation_reset'
                      | 'fan_out';
                    error?: string;
                  }
              )[];
            };
          }[];
          returns:
            | {
                /** @enum {string} */
                availability: 'available';
                node_id: string;
                value?: unknown;
              }
            | {
                /** @enum {string} */
                availability: 'unavailable';
                node_id: string | null;
                /** @enum {string} */
                reason:
                  | 'not_declared'
                  | 'graph_unavailable'
                  | 'node_not_completed'
                  | 'output_not_persisted';
              }
            | {
                /** @enum {string} */
                availability: 'truncated';
                node_id: string;
                spill_path: string | null;
                original_bytes: number | null;
              };
          artifacts: {
            root: string | null;
            files: {
              path: string;
              size: number;
              metadata?: {
                nodeId: string;
                outputType: string;
                loopGroupPath?: {
                  groupId: string;
                  iteration: number;
                }[];
                path: string;
                runId: string;
                /** Format: date-time */
                producedAt: string;
                size: number;
              };
            }[];
            limitations: {
              path: string;
              /** @enum {string} */
              kind:
                | 'missing'
                | 'unreadable'
                | 'invalid_metadata'
                | 'link_excluded'
                | 'unsupported_entry'
                | 'root_unavailable';
              code?: string;
            }[];
          };
          worktree_disposition?:
            | {
                /** @enum {string} */
                disposition: 'release';
              }
            | {
                /** @enum {string} */
                disposition: 'retained';
                /** @enum {string} */
                reason:
                  | 'resumable'
                  | 'cancelled'
                  | 'workspace_retained'
                  | 'in_use'
                  | 'uncommitted_changes'
                  | 'unpushed_commits'
                  | 'published_branch'
                  | 'check_failed';
                detail?: string;
              };
          result_commit?:
            | {
                /** @enum {boolean} */
                held: true;
                commit: string;
              }
            | {
                /** @enum {boolean} */
                held: false;
                /** @enum {string} */
                reason:
                  | 'dirty'
                  | 'not_git'
                  | 'unavailable'
                  | 'unborn'
                  | 'moved'
                  | 'concurrent'
                  | 'unobserved';
              };
        } | null;
        /** @description The predecessor when this run explicitly adopted a run in the same project. Null for supersession, a missing predecessor, or another project. */
        continued_from_run_id: string | null;
        /** @description Ids of the runs in the same project that adopted this run, oldest first. Supersessions are not listed. */
        adopted_by: string[];
        /** @description Every run this one started directly, finished or not, oldest first. Null when they could not be read. */
        sub_runs: components['schemas']['SubRun'][] | null;
        current_item: components['schemas']['RunCurrentItem'];
        /** @description The run's restart that waits or runs now, which abandoning the run leaves alone; `withdrawCommand` drops it while it waits. Absent when none is open. */
        open_restart?: {
          /** @description The start's id, which its run has too; null for one an older version recorded */
          startId: string | null;
          /** @enum {string} */
          status: 'admitted' | 'queued' | 'pending';
          runId: string | null;
          receiptId: string;
          withdrawCommand?: string;
        };
        /** @description What does a failed run's work again, or waits to, by the rule that holds the run back from attention: a live run (`by: run`), a start that supersedes a run of the same failure and has no run yet (`by: start`; its `withdrawCommand` drops it), or the open restart (`by: restart`) of run `of`, which is this run or another run of the same failure. Null when nothing does, and for a run that is not failed. */
        repair:
          | {
              /** @enum {string} */
              by: 'run';
              runId: string;
            }
          | {
              /** @enum {string} */
              by: 'start';
              start: {
                /** @description The start's id, which its run has too; null for one an older version recorded */
                startId: string | null;
                /** @enum {string} */
                status: 'queued' | 'pending';
                runId: string | null;
                receiptId: string;
                withdrawCommand: string;
              };
            }
          | {
              /** @enum {string} */
              by: 'restart';
              of: string;
              restart: {
                /** @description The start's id, which its run has too; null for one an older version recorded */
                startId: string | null;
                /** @enum {string} */
                status: 'admitted' | 'queued' | 'pending';
                runId: string | null;
                receiptId: string;
                withdrawCommand?: string;
              };
            }
          | null;
        /** @description What a failed run that cannot be resumed (`resume_refusal`) says of itself: `lines` give the reason and the way on, in the words attention uses, for an operator to read. They do not name what already does the work again; `repair` does. `restartable` is true when the way on is a restart from the run's record (`POST /api/run/restart`). Null for a run that is not failed or can be resumed. */
        refused_resume: {
          lines: string[];
          restartable: boolean;
        } | null;
        /** @description The sentence that nothing is left to do for a failed run, by the rule that keeps its failure out of attention, for an operator to read; a resume would do finished work again. Null while something is left to do, and for a run that is not failed. The `lines` of `refused_resume` hold it too. */
        failure_closed: string | null;
        usage: {
          totals: {
            usd: number | null;
            inputTokens: number | null;
            outputTokens: number | null;
          };
          coverage: {
            usd: {
              /** @enum {string} */
              state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
              recordedNodes: number;
              expectedNodes: number | null;
              gaps: {
                path?: string;
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete'
                  | 'run_not_ended'
                  | 'history_unavailable'
                  | 'history_absent'
                  | 'record_unreadable'
                  | 'measurement_source_absent'
                  | 'node_kind_unavailable'
                  | 'unfinished_execution'
                  | 'total_unavailable'
                  | 'total_invalid'
                  | 'total_mismatch'
                  | 'scope_unattributed'
                  | 'child_unavailable'
                  | 'child_usage_mismatch'
                  | 'child_cycle'
                  | 'partial_measurement';
                runId?: string;
              }[];
            };
            inputTokens: {
              /** @enum {string} */
              state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
              recordedNodes: number;
              expectedNodes: number | null;
              gaps: {
                path?: string;
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete'
                  | 'run_not_ended'
                  | 'history_unavailable'
                  | 'history_absent'
                  | 'record_unreadable'
                  | 'measurement_source_absent'
                  | 'node_kind_unavailable'
                  | 'unfinished_execution'
                  | 'total_unavailable'
                  | 'total_invalid'
                  | 'total_mismatch'
                  | 'scope_unattributed'
                  | 'child_unavailable'
                  | 'child_usage_mismatch'
                  | 'child_cycle'
                  | 'partial_measurement';
                runId?: string;
              }[];
            };
            outputTokens: {
              /** @enum {string} */
              state: 'complete' | 'partial' | 'unknown' | 'not_applicable';
              recordedNodes: number;
              expectedNodes: number | null;
              gaps: {
                path?: string;
                /** @enum {string} */
                reason:
                  | 'unsupported'
                  | 'not_reported'
                  | 'unknown'
                  | 'not_applicable'
                  | 'invalid'
                  | 'incomplete'
                  | 'run_not_ended'
                  | 'history_unavailable'
                  | 'history_absent'
                  | 'record_unreadable'
                  | 'measurement_source_absent'
                  | 'node_kind_unavailable'
                  | 'unfinished_execution'
                  | 'total_unavailable'
                  | 'total_invalid'
                  | 'total_mismatch'
                  | 'scope_unattributed'
                  | 'child_unavailable'
                  | 'child_usage_mismatch'
                  | 'child_cycle'
                  | 'partial_measurement';
                runId?: string;
              }[];
            };
          };
        };
        /** @description The engine's node states: the engine fold over the run's recorded events, also once the run has ended, so a terminal record saved under an older rule does not override it. A loop body node holds its latest round. */
        nodes: {
          node_id: string;
          /** @enum {string} */
          state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
          error?: string;
          /** @enum {string} */
          failure_kind?:
            | 'fatal'
            | 'transient'
            | 'unknown'
            | 'rate_limited'
            | 'overloaded'
            | 'timeout'
            | 'exec_failed'
            | 'output_contract'
            | 'schema_unmet'
            | 'max_iterations'
            | 'child_failed'
            | 'cancelled'
            | 'config'
            | 'outcome_unknown';
          /** @enum {string} */
          reason?:
            | 'prior_success'
            | 'when_condition'
            | 'when_condition_parse_error'
            | 'trigger_rule'
            | 'timeout';
          cause?:
            | {
                /** @enum {string} */
                kind: 'condition';
                expr: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'condition_parse_error';
                expr: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'timeout';
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'upstream_failed';
                origin: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              }
            | {
                /** @enum {string} */
                kind: 'upstream_skipped';
                origin: string;
                boundary?: {
                  includeId: string;
                  workflow: string;
                };
              };
          fan_out_outcome?: {
            tally: {
              total: number;
              completed: number;
              failed: number;
              not_started: number;
              cancelled_by_engine: number;
              cancelled_by_workflow: number;
              cancelled_out_of_band: number;
              cancelled_unattributed: number;
            };
            slots: (
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'completed';
                  child_run_id: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'failed';
                  child_run_id: string;
                  error?: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome: 'not_started';
                  error: string;
                }
              | {
                  index: number;
                  /** @enum {string} */
                  outcome:
                    | 'cancelled_by_engine'
                    | 'cancelled_by_workflow'
                    | 'cancelled_out_of_band'
                    | 'cancelled_unattributed';
                  child_run_id: string;
                  /** @enum {string} */
                  cancel_reason?:
                    | 'approval_rejected'
                    | 'operator'
                    | 'halt_node'
                    | 'precondition_failed'
                    | 'conversation_reset'
                    | 'fan_out';
                  error?: string;
                }
            )[];
          };
        }[];
        /** @description Each round of each loop_group the run has entered, in order: the body nodes it reached, with state, timing and output. Absent when the run ran no loop. */
        loop_rounds?: {
          loop_group_path: {
            groupId: string;
            iteration: number;
          }[];
          nodes: {
            node_id: string;
            /** @enum {string} */
            state: 'pending' | 'running' | 'completed' | 'failed' | 'skipped';
            error?: string;
            /** @enum {string} */
            failure_kind?:
              | 'fatal'
              | 'transient'
              | 'unknown'
              | 'rate_limited'
              | 'overloaded'
              | 'timeout'
              | 'exec_failed'
              | 'output_contract'
              | 'schema_unmet'
              | 'max_iterations'
              | 'child_failed'
              | 'cancelled'
              | 'config'
              | 'outcome_unknown';
            /** @enum {string} */
            reason?:
              | 'prior_success'
              | 'when_condition'
              | 'when_condition_parse_error'
              | 'trigger_rule'
              | 'timeout';
            cause?:
              | {
                  /** @enum {string} */
                  kind: 'condition';
                  expr: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'condition_parse_error';
                  expr: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'timeout';
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'upstream_failed';
                  origin: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                }
              | {
                  /** @enum {string} */
                  kind: 'upstream_skipped';
                  origin: string;
                  boundary?: {
                    includeId: string;
                    workflow: string;
                  };
                };
            fan_out_outcome?: {
              tally: {
                total: number;
                completed: number;
                failed: number;
                not_started: number;
                cancelled_by_engine: number;
                cancelled_by_workflow: number;
                cancelled_out_of_band: number;
                cancelled_unattributed: number;
              };
              slots: (
                | {
                    index: number;
                    /** @enum {string} */
                    outcome: 'completed';
                    child_run_id: string;
                  }
                | {
                    index: number;
                    /** @enum {string} */
                    outcome: 'failed';
                    child_run_id: string;
                    error?: string;
                  }
                | {
                    index: number;
                    /** @enum {string} */
                    outcome: 'not_started';
                    error: string;
                  }
                | {
                    index: number;
                    /** @enum {string} */
                    outcome:
                      | 'cancelled_by_engine'
                      | 'cancelled_by_workflow'
                      | 'cancelled_out_of_band'
                      | 'cancelled_unattributed';
                    child_run_id: string;
                    /** @enum {string} */
                    cancel_reason?:
                      | 'approval_rejected'
                      | 'operator'
                      | 'halt_node'
                      | 'precondition_failed'
                      | 'conversation_reset'
                      | 'fan_out';
                    error?: string;
                  }
              )[];
            };
            /** Format: date-time */
            started_at?: string;
            duration_ms?: number;
            output?: string;
            output_truncated?: boolean;
            structured_output?: unknown;
          }[];
        }[];
        /** @description Directories the run's record names, for display only: derived per request and never stored, so a client can shorten them in the run log. `worktree` is the run's working path, `run_artifacts` its artifacts directory, `artifact_runs` the directory that holds the artifacts of the project's runs, and `workflow_source` its captured workflow source. A kind is absent when the run does not record that directory. */
        known_paths: {
          /** @enum {string} */
          kind: 'worktree' | 'run_artifacts' | 'artifact_runs' | 'workflow_source';
          path: string;
        }[];
      };
      events: components['schemas']['WorkflowEvent'][];
    };
    /** @description The item's currently open asks and waits, read live rather than from this run's terminal history. Null when the run is on no item. */
    RunCurrentItem: {
      questions: {
        message: string;
      }[];
      waits: {
        event: string;
        /** @description The exact value the event will carry, e.g. the full commit id of the change's head; only an event with this value meets the wait. Or { branch: <name> } to wait until that branch has settled green; since_commit says which commits count. */
        about:
          | string
          | {
              /** @description The branch's short name, such as 'dev', not 'refs/heads/dev'. */
              branch: string;
            };
        workflow: string;
        /** Format: date-time */
        deadline: string;
        overdue: boolean;
      }[];
    } | null;
    WorkflowRun: {
      origin: {
        conversationId?: string;
        parentConversationId?: string;
        userId?: string;
      } | null;
      id: string;
      workflow_name: string;
      conversation_id: string | null;
      parent_conversation_id: string | null;
      codebase_id: string | null;
      /** @enum {string} */
      status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
      outcome: components['schemas']['WorkflowRunOutcome'];
      completed_outcome: string | null;
      user_message: string;
      metadata: components['schemas']['WorkflowRunMetadata'];
      started_at: string;
      active_phase_started_at: string | null;
      completed_at: string | null;
      last_activity_at: string | null;
      working_path: string | null;
      user_id: string | null;
      parent_run_id: string | null;
      adopted_from_run_id: string | null;
      output_root: string | null;
      checkout_baseline:
        | {
            /** @enum {string} */
            kind: 'git';
            /** Format: date-time */
            sampledAt: string;
            commit: string | null;
            tree: string | null;
            worktree:
              | {
                  /** @enum {string} */
                  status: 'clean';
                }
              | {
                  /** @enum {string} */
                  status: 'dirty';
                  /** @enum {string} */
                  content: 'complete' | 'incomplete';
                  staged: number;
                  unstaged: number;
                  untracked: number;
                  manifest: {
                    pointer: {
                      /** @enum {string} */
                      type: 'archon_artifact';
                      run_id: string;
                      path: string;
                    };
                    sha256: string;
                    entries: number;
                  };
                };
            cutFromCommit?: string;
          }
        | {
            /** @enum {string} */
            kind: 'not_git';
            /** Format: date-time */
            sampledAt: string;
          }
        | {
            /** @enum {string} */
            kind: 'unavailable';
            /** Format: date-time */
            sampledAt: string;
            /** @enum {string} */
            reason: 'git_failed' | 'unsupported_backend' | 'probe_failed';
          }
        | null;
      item_id: string | null;
      /** Format: date-time */
      files_retired_at: string | null;
      /** Format: date-time */
      owner_seen_at?: string | null;
      /** @description The inputs the run was invoked with (`--input`, `runStart`'s `inputs`, a parent's `with:`), as text by name: not the pack settings and declared defaults `metadata.inputs` also holds. What re-running the run supplies again; an input declared `from: message` holds the run's message, so send that input or the message, not both. Empty for a run started before runs recorded it. */
      supplied_inputs: {
        [key: string]: string;
      };
      attention: components['schemas']['RunAttention'] | null;
      /** @description An operator's pause (`archon workflow pause`): `requested` while the run still runs the nodes, loop rounds and list items it had started and pauses once they finish, `paused` once it stopped, with who asked, through which surface and when. Null when the run is in neither. Derived from the run row; a resume ends it. */
      operator_pause: {
        /** @enum {string} */
        state: 'requested' | 'paused';
        requested: {
          /** Format: date-time */
          at: string;
          via: string;
          by:
            | {
                /** @description The operator's name: the name of the operator token the request was made with; else the name given with `--as`; else the install operator (`ARCHON_USER_ID`, else `$USER`, else `operator`). Whether a token proved it is recorded beside the answerer (`attentionAnswererProofSchema`). It is attribution: authorization never reads it. */
                declared: string;
              }
            | {
                /** @description The Archon user Archon itself resolved the caller to: a signed-in web user or a chat platform sender. */
                userId: string;
              }
            | null;
          /**
           * @description `token`: the request carried an operator token and the name is that token's name. `declared`: the name came from `--as`, or it is the install operator, and nothing checked it. Null or absent: the record does not say, as for an older record or a `userId` answerer, whom Archon resolved itself. Attribution: authorization never reads it.
           * @enum {string|null}
           */
          byProof: 'token' | 'declared' | null;
          fromRun: {
            runId: string;
            nodePath: string;
          } | null;
        };
        /** Format: date-time */
        pausedAt: string | null;
        /** @description Who asked and through which surface, in the words every Archon surface uses; the surface alone when nobody is named. For display: `requested` holds the fields. */
        who: string;
      } | null;
      /** @description Set while the run is stopping: it was asked to stop (`runCancel`, or `runAbandon` of a run above it) and its executor has not recorded it cancelled yet, with when and who asked. A stopping run may read running or paused; it asks nothing and takes no answer. Null otherwise. Derived from the run row; a resume ends it. */
      stop_request: {
        /** Format: date-time */
        at: string;
        by: string | null;
        /** @enum {boolean} */
        inherited?: true;
      } | null;
      /** @description The ref of the event wait the run is paused at: what `POST /api/wait/signal` and `archon workflow signal --ref` take. Null when the run is not paused at an event wait. Derived from the run row. */
      event_wait_ref: string | null;
      /**
       * @description Why the run cannot be resumed. Every read says what the run's record alone refuses: `files_retired` (retention retired its files), `source_unavailable` (it failed because its workflow source could not be used) or `no_checkout` (it has no checkout, as a run that failed before its checkout was prepared). `GET /api/workflows/runs/{runId}` gives a failed run the answer of `failed.resumeRefusal` on its attention item, which also covers a checkout that is gone and a resume that would only fail again; a list does not read that. Null when nothing read refuses one; a resume still checks the run's status, owner, waits and source.
       * @enum {string|null}
       */
      resume_refusal:
        | 'files_retired'
        | 'source_unavailable'
        | 'no_checkout'
        | 'checkout_released'
        | 'checkout_missing'
        | 'other_home'
        | 'source_home_unknown'
        | 'budget_refused'
        | 'max_iterations'
        | 'child_limit'
        | 'child_cancelled'
        | null;
      /** @description The outcome to show for the run: `succeeded` or `failed` for the boolean form, or a named outcome. A run completed by an Archon from before `completed_outcome` shows its `outcome`. Null for a run that did not complete or declared no outcome. Derived from the run row. */
      displayed_outcome: string | null;
    };
    WorkflowEvent: {
      id: string;
      workflow_run_id: string;
      event_type: string;
      step_index: number | null;
      step_name: string | null;
      data: {
        [key: string]: unknown;
      };
      /** Format: date-time */
      created_at: string;
      event_order?: number | null;
      /**
       * @description What `data.cost_usd` measures, by the engine's rule: `own` is the node's own spend; `total` restates spend other rows of the run carry. Present only on rows with a `cost_usd`.
       * @enum {string}
       */
      cost_scope?: 'own' | 'total';
    };
    ProviderEventsResponse: {
      events: components['schemas']['ProviderEventRecord'][];
    };
    ProviderEventRecord: {
      attemptId: string | null;
      seq: number;
      /** Format: date-time */
      observedAt: string;
      event:
        | {
            /** @enum {string} */
            type: 'agent_message_chunk';
            text: string;
            /** @enum {boolean} */
            continuesPreviousBlock?: true;
          }
        | {
            /** @enum {string} */
            type: 'agent_thought_chunk';
            text: string;
          }
        | {
            /** @enum {string} */
            type: 'tool_call';
            toolCallId: string;
            name: string;
            title?: string;
            rawInput?:
              | string
              | number
              | boolean
              | {
                  [key: string]: unknown;
                }
              | unknown[]
              | null;
          }
        | {
            /** @enum {string} */
            type: 'tool_call_update';
            toolCallId: string;
            /** @enum {string} */
            status: 'completed' | 'failed' | 'cancelled';
            /** @enum {boolean} */
            refused?: true;
            output?: string;
            /** @enum {boolean} */
            outputTruncated?: true;
            exitCode?: number;
          }
        | {
            code: string;
            message: string;
            /** @enum {string} */
            type: 'warning';
          }
        | {
            /** @enum {string} */
            type: 'mcp_server_status';
            server: string;
            /** @enum {string} */
            status: 'connected' | 'failed' | 'needs_auth' | 'pending' | 'disabled';
            error?: string;
          }
        | {
            /** @enum {string} */
            type: 'compaction';
            /** @enum {string} */
            phase: 'started' | 'completed';
            /** @enum {string} */
            trigger?: 'manual' | 'auto';
            tokensBefore?: number;
            tokensAfter?: number;
          }
        | {
            /** @enum {string} */
            type: 'subtask';
            taskId: string;
            /** @enum {string} */
            status: 'started' | 'running' | 'completed' | 'failed' | 'stopped';
            description?: string;
            summary?: string;
            taskType?: string;
            parentToolCallId?: string;
            lastToolName?: string;
            outputFile?: string;
            usage?: {
              [key: string]: unknown;
            };
          }
        | {
            /** @enum {string} */
            type: 'hook';
            hookId: string;
            hookName: string;
            hookEvent: string;
            /** @enum {string} */
            status: 'started' | 'succeeded' | 'failed' | 'cancelled';
            exitCode?: number;
          }
        | {
            /** @enum {string} */
            type: 'state_update';
            /** @enum {string} */
            state: 'running' | 'requires_action';
          }
        | {
            /** @enum {string} */
            type: 'heartbeat';
          };
      runId: string;
      stepName: string;
    };
    WorkflowRunGraph: {
      nodes: {
        id: string;
        kind: components['schemas']['WorkflowNodeKind'];
        dependsOn: string[];
        loopGroup: string | null;
        blocks: {
          include: string;
          workflow: string;
        }[];
        fanOut: {
          workflow: string;
        } | null;
        maxIterations?: number;
        display?: {
          label: string;
          text?: string;
        };
      }[];
    };
    MetricsReport: {
      window: {
        since: string;
        until: string;
      };
      metrics: {
        name: string;
        /** @enum {string} */
        kind: 'count' | 'score';
        unit: string;
        calibrates: string | null;
        headline_instrument: string | null;
        headline_measured_by: string[];
        instruments: {
          instrument: string | null;
          measured_by: string[];
          value: number;
          median?: number;
          n: number;
          interval: {
            low: number;
            high: number;
          } | null;
          cost: {
            usd: number | null;
            input_tokens: number | null;
            output_tokens: number | null;
            runs: number;
            runs_without_cost: number;
            runs_without_tokens: number;
            runs_partial_cost: number;
            runs_missing: number;
          };
          compare?: {
            at: string;
            before: {
              value: number | null;
              n: number;
              interval: {
                low: number;
                high: number;
              } | null;
            };
            after: {
              value: number | null;
              n: number;
              interval: {
                low: number;
                high: number;
              } | null;
            };
            delta: number | null;
            delta_interval: {
              low: number;
              high: number;
            } | null;
            separated: boolean;
            straddling: number;
            unattributed: number;
          };
          by_model?: {
            node: string;
            groups: (
              | {
                  /** @enum {string} */
                  split: 'model';
                  label: string;
                  value: number;
                  n: number;
                  interval: {
                    low: number;
                    high: number;
                  } | null;
                  cost: {
                    usd: number | null;
                    input_tokens: number | null;
                    output_tokens: number | null;
                    runs: number;
                    runs_without_cost: number;
                    runs_without_tokens: number;
                    runs_partial_cost: number;
                    runs_missing: number;
                  };
                  delta_vs_rest: number | null;
                  delta_interval_vs_rest: {
                    low: number;
                    high: number;
                  } | null;
                  separated: boolean;
                  requested_models: string[];
                  resolved_models: string[];
                }
              | {
                  /** @enum {string} */
                  split: 'mixed';
                  value: number;
                  n: number;
                  interval: {
                    low: number;
                    high: number;
                  } | null;
                  cost: {
                    usd: number | null;
                    input_tokens: number | null;
                    output_tokens: number | null;
                    runs: number;
                    runs_without_cost: number;
                    runs_without_tokens: number;
                    runs_partial_cost: number;
                    runs_missing: number;
                  };
                  delta_vs_rest: number | null;
                  delta_interval_vs_rest: {
                    low: number;
                    high: number;
                  } | null;
                  separated: boolean;
                  requested_models: string[];
                  resolved_models: string[];
                }
              | {
                  /** @enum {string} */
                  split: 'none';
                  value: number;
                  n: number;
                  interval: {
                    low: number;
                    high: number;
                  } | null;
                  cost: {
                    usd: number | null;
                    input_tokens: number | null;
                    output_tokens: number | null;
                    runs: number;
                    runs_without_cost: number;
                    runs_without_tokens: number;
                    runs_partial_cost: number;
                    runs_missing: number;
                  };
                  delta_vs_rest: number | null;
                  delta_interval_vs_rest: {
                    low: number;
                    high: number;
                  } | null;
                  separated: boolean;
                  requested_models: string[];
                  resolved_models: string[];
                }
            )[];
            unattributed: number;
          };
          by_dimension?: {
            key: string;
            groups: (
              | {
                  /** @enum {string} */
                  split: 'value';
                  label: string;
                  value: number;
                  n: number;
                  interval: {
                    low: number;
                    high: number;
                  } | null;
                  cost: {
                    usd: number | null;
                    input_tokens: number | null;
                    output_tokens: number | null;
                    runs: number;
                    runs_without_cost: number;
                    runs_without_tokens: number;
                    runs_partial_cost: number;
                    runs_missing: number;
                  };
                  delta_vs_rest: number | null;
                  delta_interval_vs_rest: {
                    low: number;
                    high: number;
                  } | null;
                  separated: boolean;
                  compare?: {
                    at: string;
                    before: {
                      value: number | null;
                      n: number;
                      interval: {
                        low: number;
                        high: number;
                      } | null;
                    };
                    after: {
                      value: number | null;
                      n: number;
                      interval: {
                        low: number;
                        high: number;
                      } | null;
                    };
                    delta: number | null;
                    delta_interval: {
                      low: number;
                      high: number;
                    } | null;
                    separated: boolean;
                    straddling: number;
                    unattributed: number;
                  };
                }
              | {
                  /** @enum {string} */
                  split: 'none';
                  value: number;
                  n: number;
                  interval: {
                    low: number;
                    high: number;
                  } | null;
                  cost: {
                    usd: number | null;
                    input_tokens: number | null;
                    output_tokens: number | null;
                    runs: number;
                    runs_without_cost: number;
                    runs_without_tokens: number;
                    runs_partial_cost: number;
                    runs_missing: number;
                  };
                  delta_vs_rest: number | null;
                  delta_interval_vs_rest: {
                    low: number;
                    high: number;
                  } | null;
                  separated: boolean;
                  compare?: {
                    at: string;
                    before: {
                      value: number | null;
                      n: number;
                      interval: {
                        low: number;
                        high: number;
                      } | null;
                    };
                    after: {
                      value: number | null;
                      n: number;
                      interval: {
                        low: number;
                        high: number;
                      } | null;
                    };
                    delta: number | null;
                    delta_interval: {
                      low: number;
                      high: number;
                    } | null;
                    separated: boolean;
                    straddling: number;
                    unattributed: number;
                  };
                }
            )[];
          };
          latest: {
            value: number;
            at: string;
            subject: string | null;
          };
          series: {
            day: string;
            value: number;
            n: number;
          }[];
        }[];
      }[];
      refused: (
        | {
            /** @enum {string} */
            reason: 'invalid';
            run_id: string;
            workflow_name: string;
            node_id: string;
            completed_at: string;
            errors: string[];
          }
        | {
            /** @enum {string} */
            reason: 'definition_conflict';
            run_id: string;
            workflow_name: string;
            node_id: string;
            completed_at: string;
            name: string;
            definition: {
              /** @enum {string} */
              kind: 'count' | 'score';
              unit: string;
              calibrates: string | null;
            };
            offered: {
              /** @enum {string} */
              kind: 'count' | 'score';
              unit: string;
              calibrates: string | null;
            };
          }
      )[];
    };
    MetricViews: {
      packs: {
        pack: string;
        /** @enum {string} */
        source: 'project' | 'bundled' | 'global' | 'installed';
        names: {
          [key: string]: string;
        };
        cards: (
          | {
              /** @enum {string} */
              shape: 'count';
              title: string;
              metric: string;
              breakdown?: {
                metric: string;
                label: string;
              }[];
            }
          | {
              /** @enum {string} */
              shape: 'ratio';
              title: string;
              numerator: string;
              denominator: string;
              denominator_label?: string;
              calibration?: {
                metric: string;
                label: string;
                rough_below: number;
              };
            }
          | {
              /** @enum {string} */
              shape: 'cost_per';
              title: string;
              metric: string;
              cost_of?: string;
            }
          | {
              /** @enum {string} */
              shape: 'score';
              title: string;
              metric: string;
              /** @enum {string} */
              statistic: 'mean' | 'median';
              unit: string;
            }
        )[];
      }[];
      errors: {
        pack: string;
        /** @enum {string} */
        source: 'project' | 'bundled' | 'global' | 'installed';
        error: string;
      }[];
    };
    Observing: {
      lastPass: {
        at: string;
        pid: number;
        host?: string;
        ok: boolean;
        parts: {
          wake?: {
            at: string;
            ok: boolean;
            errors: string[];
          };
          observe?: {
            at: string;
            ok: boolean;
            errors: string[];
          };
          attention?: {
            at: string;
            ok: boolean;
            errors: string[];
          };
          retention?: {
            at: string;
            ok: boolean;
            errors: string[];
            runs?: number;
            bytes?: number;
            kept?: {
              runId: string;
              reason: string;
              detail?: string;
            }[];
            unlocated?: {
              runId: string;
              reason: string;
            }[];
            events?: number;
          };
        };
        lastFailure?: {
          at: string;
          errors: string[];
        };
        lastExit?: {
          at: string;
          pid: number;
          host?: string;
          code: number;
          reason: string;
        };
        lastRecordFailure?: {
          since: string;
          at: string;
          path: string;
          error: string;
        };
        sources?: string;
        key?: string;
        installation?: string;
        revision?: string;
      } | null;
      lastPassUnreadable: string | null;
    };
    ForgeSubjects: {
      issues: {
        number: number;
        title: string | null;
        /** @enum {string|null} */
        state: 'open' | 'closed' | null;
        url: string | null;
        pending: boolean;
        reason?: string;
      }[];
      changes: {
        run: string;
        url: string | null;
        merged: boolean | 'unknown' | 'pending';
        mergedAt: string | null;
        number: number | null;
        reason?: string;
      }[];
    };
    PackGraph: {
      pack: string;
      loaded: {
        /** @enum {string} */
        source: 'project' | 'bundled' | 'global' | 'installed';
        key: string;
        dir: string | null;
      }[];
      otherCopies: {
        /** @enum {string} */
        source: 'project' | 'bundled' | 'global' | 'installed';
        key: string;
        dir: string | null;
      }[];
      stages: {
        name: string;
        workflow: string;
        entry: boolean;
        roles: {
          role: string;
          fallback: string;
        }[];
        inFlow: boolean;
        returns: string | null;
        outcome: {
          field: string;
          /** @enum {string} */
          form: 'enum' | 'boolean';
          values: {
            value: string;
            startsNothing: boolean;
            ends: boolean;
            stops: boolean;
            display?: {
              label?: string;
              story?:
                | string
                | {
                    withChange: string;
                    withoutChange: string;
                  };
            };
          }[];
        } | null;
        observes: boolean;
        asks: boolean;
        waits: boolean;
        options:
          | {
              id: string;
              label?: string;
              does?: string;
              cost?: string;
            }[]
          | null;
        nodes: {
          id: string;
          kind: components['schemas']['WorkflowNodeKind'];
          dependsOn: string[];
          loopGroup: string | null;
          blocks: {
            include: string;
            workflow: string;
          }[];
          fanOut: {
            workflow: string;
          } | null;
          maxIterations?: number;
          display?: {
            label: string;
            text?: string;
          };
        }[];
        display?: {
          label: string;
          short?: string;
          blurb?: string;
          story?:
            | string
            | {
                withChange: string;
                withoutChange: string;
              };
          phases?: {
            label: string;
            cards: {
              title: string;
              text: string;
              icon: string;
              kind: string;
              covers: string[];
            }[];
          }[];
          marks?: {
            node: string;
            outcome: string;
            means: string;
          }[];
          results?: {
            [key: string]: string;
          };
          replaces?: {
            workflow: string;
            loops?: {
              [key: string]: string;
            };
            marks?: {
              node: string;
              outcome: string;
              means: string;
            }[];
            results?: {
              [key: string]: string;
            };
          }[];
        };
      }[];
      entries: {
        binding: string;
        /** @enum {string} */
        kind: 'timer' | 'event' | 'fire';
        stage: string;
      }[];
      document: {
        path: string;
        problems: string[];
        text: string;
        words?: {
          [key: string]: string;
        };
        exit?: string;
      } | null;
      metricViews: {
        names: {
          [key: string]: string;
        };
        cards: (
          | {
              /** @enum {string} */
              shape: 'count';
              title: string;
              metric: string;
              breakdown?: {
                metric: string;
                label: string;
              }[];
            }
          | {
              /** @enum {string} */
              shape: 'ratio';
              title: string;
              numerator: string;
              denominator: string;
              denominator_label?: string;
              calibration?: {
                metric: string;
                label: string;
                rough_below: number;
              };
            }
          | {
              /** @enum {string} */
              shape: 'cost_per';
              title: string;
              metric: string;
              cost_of?: string;
            }
          | {
              /** @enum {string} */
              shape: 'score';
              title: string;
              metric: string;
              /** @enum {string} */
              statistic: 'mean' | 'median';
              unit: string;
            }
        )[];
        problem: string | null;
      } | null;
      groups: {
        name: string;
        blurb?: string;
        stages: string[];
        kind?: string;
      }[];
      capacity: {
        resource: string;
        stages: string[];
        declared: number | null;
      }[];
      settings: {
        name: string;
        description: string | null;
        /** @enum {string} */
        type: 'string' | 'bool' | 'list' | 'enum';
        default: string | null;
        value: string | null;
      }[];
      settingsFile: {
        path: string;
        read: boolean;
        problems: string[];
      };
      arrows: (
        | {
            from:
              | {
                  stage: string;
                  outcome: string;
                }
              | {
                  stage: string;
                  /** @enum {string} */
                  settled: 'answered' | 'withdrawn' | 'any';
                  option?: string;
                };
            to: string;
            linked: {
              /** @enum {string} */
              kind: 'depends_on' | 'part_of' | 'duplicate_of';
              /** @enum {string} */
              holder: 'from' | 'to';
              items?: string;
              entries: {
                [key: string]: string;
              };
            } | null;
            /** @enum {boolean} */
            active: true;
            declared: {
              binding: string;
              problems: string[];
            } | null;
            installed: {
              file: string;
              sourceInstanceId: string;
              problems: string[];
            };
          }
        | {
            from:
              | {
                  stage: string;
                  outcome: string;
                }
              | {
                  stage: string;
                  /** @enum {string} */
                  settled: 'answered' | 'withdrawn' | 'any';
                  option?: string;
                };
            to: string;
            linked: {
              /** @enum {string} */
              kind: 'depends_on' | 'part_of' | 'duplicate_of';
              /** @enum {string} */
              holder: 'from' | 'to';
              items?: string;
              entries: {
                [key: string]: string;
              };
            } | null;
            /** @enum {boolean} */
            active: false;
            declared: {
              binding: string;
              problems: string[];
            };
            installed: unknown;
          }
      )[];
      fanOutBlocks: {
        workflow: string;
        nodes: {
          id: string;
          kind: components['schemas']['WorkflowNodeKind'];
          dependsOn: string[];
          loopGroup: string | null;
          blocks: {
            include: string;
            workflow: string;
          }[];
          fanOut: {
            workflow: string;
          } | null;
          maxIterations?: number;
          display?: {
            label: string;
            text?: string;
          };
        }[];
      }[];
      discoveryErrors: {
        filename: string;
        workflowName: string | null;
        error: string;
      }[];
      unreadTriggerFiles: {
        file: string;
        reason: string;
        fix: string;
      }[];
    };
    InstalledPlugins: {
      plugins: {
        id: string;
        kind: string;
        name: string;
        tag: string | null;
        commit: string | null;
        folder?: {
          path: string;
          digest: string;
        };
        archon: string | null;
        update?:
          | {
              /** @enum {string} */
              state: 'current';
            }
          | {
              /** @enum {string} */
              state: 'available';
              tag?: string;
              commit?: string;
              folder?: string;
            }
          | {
              /** @enum {string} */
              state: 'blocked';
              reason: string;
              tag?: string;
              commit?: string;
              folder?: string;
            }
          | {
              /** @enum {string} */
              state: 'pinned';
            }
          | {
              /** @enum {string} */
              state: 'follows-archon';
            }
          | {
              /** @enum {string} */
              state: 'runs-from-source';
            }
          | {
              /** @enum {string} */
              state: 'unknown';
              reason: string;
            };
      }[];
      broken: {
        id: string;
        /** @enum {string} */
        state: 'unavailable' | 'unreadable';
        message: string;
        /** @description The changes of `POST /api/plugins` offered as a repair */
        repairs: ('update' | 'remove')[];
      }[];
      configured: {
        /** @enum {string} */
        kind: 'forge' | 'chat';
        plugin?: string;
        source?: string;
        problem?: string;
      }[];
    };
    PluginChangeResult: {
      report: string[];
      needsRestart: boolean;
    };
    PluginChangeInput: {
      /** @enum {string} */
      change: 'add' | 'update' | 'remove';
      /** @description The plugin as `archon plugin` takes it: `owner/repo[/path][@tag]` */
      plugin: string;
    };
    PluginMarketplace: {
      generatedAt: string;
      notice: string;
      plugins: {
        id: string;
        kind: string;
        name: string;
        description: string;
        official: boolean;
        archived: boolean;
        archon: string | null;
        /** @description Why `archon plugin add` without a tag fails on every Archon, as of `generatedAt`; empty when nothing found here stops it. Another release, named by its tag, may still install. */
        problems?: string[];
        pushedAt: string;
        compatible: boolean;
        installCommand: string;
      }[];
    };
    ListArtifactsResponse: {
      files: components['schemas']['ArtifactFile'][];
      /** @description Paths relative to the artifacts directory that could not be read, so whatever they hold is missing from `files`. An empty string is the artifacts directory itself. */
      unreadable: string[];
    };
    ArtifactFile: {
      path: string;
      size: number;
      modifiedAt: string;
    };
    ConfigResponse: {
      config: components['schemas']['SafeConfig'];
      database: string;
    };
    SafeConfig: {
      botName: string;
      assistant?: string;
      assistants: {
        [key: string]: components['schemas']['ProviderDefaults'];
      };
      streaming: {
        [key: string]: 'stream' | 'batch';
      };
      concurrency: {
        maxConversations: number;
      };
      defaults: {
        loadDefaultCommands: boolean;
        loadDefaultWorkflows: boolean;
      };
      tiers?: components['schemas']['TiersConfig'];
      tierDefaults?: components['schemas']['TiersConfig'];
      aliases?: {
        [key: string]: components['schemas']['TierEntry'];
      };
    };
    ProviderDefaults: {
      [key: string]: unknown;
    };
    TiersConfig: {
      small?: components['schemas']['TierEntry'];
      medium?: components['schemas']['TierEntry'];
      large?: components['schemas']['TierEntry'];
    };
    ProjectConfigResponse: {
      config: components['schemas']['SafeConfig'];
      envKeys: string[];
      baseBranch?: {
        branch: string;
        /** @enum {string} */
        source: 'worktree_config' | 'project';
      };
    };
    UpdateAssistantConfigBody: {
      assistant?: string;
      assistants?: {
        [key: string]: components['schemas']['ProviderDefaults'];
      };
    };
    UpdateTiersBody: {
      tiers: {
        small?: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
        medium?: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
        large?: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
      };
    };
    UpdateAliasesBody: {
      aliases: {
        [key: string]: {
          provider: string;
          model: string;
          /** @enum {string} */
          effort?: 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';
        } | null;
      };
    };
    ProviderListResponse: {
      providers: components['schemas']['ProviderInfo'][];
    };
    ProviderInfo: {
      id: string;
      displayName: string;
      capabilities: components['schemas']['ProviderCapabilities'];
      builtIn: boolean;
      effortLevels?: (
        | 'minimal'
        | 'low'
        | 'medium'
        | 'high'
        | 'xhigh'
        | 'max'
        | 'ultra'
        | 'persistent'
      )[];
    };
    ProviderCapabilities: {
      /** @enum {string} */
      backgroundWork: 'reported' | 'none' | 'unobserved';
      sessionResume: boolean;
      sessionFork?: boolean;
      turnMessages?: boolean;
      mcp: boolean;
      hooks: boolean;
      skills: boolean;
      plugins: boolean;
      agents: boolean;
      toolRestrictions: boolean;
      knownToolNames?: string[];
      renamedTools?: {
        [key: string]: string;
      };
      structuredOutput: 'enforced' | 'best-effort' | false;
      /** @enum {string} */
      structuredOutputCorrection?: 'fresh-session' | 'same-session';
      requiresAllPropertiesRequired: boolean;
      envInjection: boolean;
      costControl: boolean;
      costReporting: boolean;
      tokenReporting?: boolean;
      stopReasonReporting?: boolean;
      turnCountReporting?: boolean;
      resolvedModelReporting?: boolean;
      effortControl: boolean;
      fallbackModel: boolean;
      sandbox: boolean;
      settingSources: boolean;
      nativeTools: boolean;
      containerExec: boolean;
    };
    ProviderModelCatalog:
      | {
          /** @enum {string} */
          state: 'models';
          models: components['schemas']['ProviderModel'][];
        }
      | {
          /** @enum {string} */
          state: 'not_connected';
        }
      | {
          /** @enum {string} */
          state: 'unsupported';
        }
      | {
          /** @enum {string} */
          state: 'failed';
          reason: string;
        };
    ProviderModel: {
      id: string;
      label: string;
      reasoningLevels?: string[];
      effortLevels?: (
        | 'minimal'
        | 'low'
        | 'medium'
        | 'high'
        | 'xhigh'
        | 'max'
        | 'ultra'
        | 'persistent'
      )[];
    };
    /** @enum {string} */
    ModelCatalogScope: 'install' | 'user';
    CredentialStatus:
      | {
          /** @enum {string} */
          state: 'usable';
          /** @enum {string} */
          source: 'archon' | 'native';
        }
      | {
          /** @enum {string} */
          state: 'not_connected';
          /** @enum {string} */
          source: 'archon' | 'native';
        }
      | {
          /** @enum {string} */
          state: 'unusable';
          /** @enum {string} */
          source: 'archon' | 'native';
          evidence: string;
        }
      | {
          /** @enum {string} */
          state: 'check_failed';
          /** @enum {string} */
          source: 'archon' | 'native';
          evidence: string;
        }
      | {
          /** @enum {string} */
          state: 'not_checked';
          /** @enum {string} */
          source: 'archon' | 'native';
        };
    CodebaseEnvironmentsResponse: {
      environments: components['schemas']['IsolationEnvironment'][];
    };
    IsolationEnvironment: {
      id: string;
      codebase_id: string;
      branch_name: string;
      working_path: string;
      status: string;
      created_at: string;
      updated_at: string;
      days_since_activity: number;
    };
    ProjectForge:
      | {
          /** @enum {string} */
          kind: 'none';
        }
      | {
          /** @enum {string} */
          kind: 'unresolved';
          error: {
            /** @enum {string} */
            kind:
              | 'unavailable'
              | 'rate_limited'
              | 'no_plugin_for_host'
              | 'unsupported_op'
              | 'no_credential'
              | 'authorization'
              | 'not_found'
              | 'conflict'
              | 'forge_error'
              | 'invalid_request'
              | 'invalid_response'
              | 'duplicate_host'
              | 'process_failed'
              | 'timeout';
            message: string;
          };
        }
      | {
          /** @enum {string} */
          kind: 'forge';
          forge: {
            name: string;
            icon?: string;
          };
          repo: {
            host: string;
            path: string;
          };
          plugin: {
            name: string;
            version: string;
          };
          overview:
            | {
                /** @enum {string} */
                status: 'ok';
                /** Format: date-time */
                syncedAt: string;
                value: {
                  repo: {
                    host: string;
                    path: string;
                    /** @enum {boolean} */
                    hostClaim?: true;
                    claimHost?: string;
                  };
                  /** Format: date-time */
                  since: string;
                  /** Format: uri */
                  url: string;
                  name: string;
                  description?: string | null;
                  stars?: number;
                  forks?: number;
                  default_branch?: string;
                  latest_release?: {
                    name: string;
                    /** Format: uri */
                    url: string;
                  } | null;
                  actor?: {
                    login: string;
                  };
                  stats: {
                    issues_open?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    issues_unlabeled?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    issues_bugs?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    issues_assigned_to_actor?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    prs_open?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    prs_draft?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    prs_review_requested_from_actor?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    prs_merged_since?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                    issues_closed_since?: {
                      count: number;
                      /** Format: uri */
                      url: string;
                    };
                  };
                  pull_requests?: {
                    ref: {
                      repo: {
                        host: string;
                        path: string;
                        /** @enum {boolean} */
                        hostClaim?: true;
                        claimHost?: string;
                      };
                      number: number;
                    };
                    /** @enum {string} */
                    kind: 'issue' | 'pr';
                    /** Format: uri */
                    url: string;
                    /** @enum {string} */
                    state: 'open' | 'closed';
                    title: string;
                    /** Format: date-time */
                    updatedAt: string;
                    author?: {
                      host: string;
                      id: string;
                      login: string | null;
                      /** @enum {string|null} */
                      type?: 'user' | 'bot' | 'organization' | null;
                    } | null;
                    labels?: string[];
                    is_draft?: boolean;
                  }[];
                  issues?: {
                    ref: {
                      repo: {
                        host: string;
                        path: string;
                        /** @enum {boolean} */
                        hostClaim?: true;
                        claimHost?: string;
                      };
                      number: number;
                    };
                    /** @enum {string} */
                    kind: 'issue' | 'pr';
                    /** Format: uri */
                    url: string;
                    /** @enum {string} */
                    state: 'open' | 'closed';
                    title: string;
                    /** Format: date-time */
                    updatedAt: string;
                    author?: {
                      host: string;
                      id: string;
                      login: string | null;
                      /** @enum {string|null} */
                      type?: 'user' | 'bot' | 'organization' | null;
                    } | null;
                    labels?: string[];
                    is_draft?: boolean;
                  }[];
                };
              }
            | {
                /** @enum {string} */
                status: 'failed';
                error: {
                  /** @enum {string} */
                  kind:
                    | 'unavailable'
                    | 'rate_limited'
                    | 'no_plugin_for_host'
                    | 'unsupported_op'
                    | 'no_credential'
                    | 'authorization'
                    | 'not_found'
                    | 'conflict'
                    | 'forge_error'
                    | 'invalid_request'
                    | 'invalid_response'
                    | 'duplicate_host'
                    | 'process_failed'
                    | 'timeout';
                  message: string;
                };
                remedy?: string;
              };
        };
    WebPushKey: {
      publicKey: string;
    };
    WebPushSuccess: {
      /** @enum {boolean} */
      success: true;
    };
    WebPushSubscription: {
      /** Format: uri */
      endpoint: string;
      keys: {
        p256dh: string;
        auth: string;
      };
    };
    WebPushDelete: {
      /** Format: uri */
      endpoint: string;
    };
    HealthResponse: {
      status: string;
      adapter: string;
      concurrency: {
        /** @description Conversations holding a processing slot plus background workflow conversations */
        active: number;
        queuedTotal: number;
        maxConcurrent: number;
        /** @description Age of the oldest conversation holding a processing slot in this process. Background workflow runs are counted in `active` but not aged here; see /api/dashboard/runs. */
        oldestActiveAgeMs: number | null;
        /** @description Age of the oldest waiting message */
        oldestQueuedAgeMs: number | null;
      };
      runningWorkflows: number;
      version?: string;
      commit?: components['schemas']['AppCommit'];
      is_docker: boolean;
      is_wsl: boolean;
      wsl_distro?: string;
      /** @description Opaque id of the Archon home this server serves. Compare it with that home's `store-id` file to confirm the server serves the home you mean. Omitted when the home has no readable store id. */
      storeId?: string;
      activePlatforms?: string[];
      attentionDestinations?: {
        id: string;
        /** @enum {string} */
        state: 'active' | 'no_subscribers' | 'plugin_down' | 'misconfigured';
      }[];
      schema?: {
        createdAppVersion: string | null;
        appVersion: string;
        createdAt: string | null;
        appliedAt: string | null;
      };
    };
    AppCommit: {
      /** @description Short hash of the commit the running server was built or started from */
      sha: string;
      /** @description Committer date of that commit (ISO 8601). Null in a compiled binary, which embeds only the hash. */
      committedAt: string | null;
    };
    UpdateCheckResponse: {
      updateAvailable: boolean;
      currentVersion: string;
      latestVersion: string;
      releaseUrl: string;
    };
  };
}

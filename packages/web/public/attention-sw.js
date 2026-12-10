const attentionBodies = {
  gate: 'Waiting for your decision',
  attention: 'Needs attention',
  terminal: 'Run finished',
  stalled: ({ nodeId, tools }) => `No progress at ${nodeId}: ${tools.join(', ')} still open`,
};

self.addEventListener('push', event => {
  const payload = event.data.json();
  const { runId, workflowName, kind } = payload;
  if (
    typeof runId !== 'string' ||
    typeof workflowName !== 'string' ||
    !Object.hasOwn(attentionBodies, kind)
  ) {
    throw new Error('Invalid attention push');
  }
  const body = attentionBodies[kind];
  event.waitUntil(
    self.registration.showNotification(workflowName, {
      body: typeof body === 'function' ? body(payload) : body,
      tag: runId,
      data: { runId },
    })
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  // The scope is the UI's root, base path included (the page registers it there).
  const target = new URL(
    `runs/${encodeURIComponent(event.notification.data.runId)}`,
    self.registration.scope
  );
  event.waitUntil(
    (async () => {
      // navigate() rejects for a tab this worker does not control, such as the tab that
      // enabled push before reloading; those tabs get a new window instead.
      const windows = await self.clients.matchAll({ type: 'window' });
      const existing = windows.find(client => new URL(client.url).origin === target.origin);
      if (existing) {
        const navigated = await existing.navigate(target.href);
        if (navigated) return navigated.focus();
      }
      return self.clients.openWindow(target.href);
    })()
  );
});

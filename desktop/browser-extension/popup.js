chrome.runtime.sendMessage({ type: 'GET_STATUS' }, (state) => {
  const badge = document.getElementById('agent-badge');
  const browserEl = document.getElementById('browser');
  const domainEl = document.getElementById('domain');
  const idleEl = document.getElementById('idle');

  if (!state) {
    badge.textContent = 'Inactive';
    badge.className = 'badge offline';
    return;
  }

  if (state.agentReachable) {
    badge.textContent = 'Connected';
    badge.className = 'badge ok';
  } else {
    badge.textContent = 'Agent Offline';
    badge.className = 'badge offline';
  }

  browserEl.textContent = state.browser || 'Chromium';
  domainEl.textContent = state.domain || '(none / internal)';
  idleEl.textContent = state.idleState || 'active';
});

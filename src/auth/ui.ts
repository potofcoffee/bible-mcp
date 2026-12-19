// SPDX-License-Identifier: GPL-3.0-or-later
export function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/gu,
    (character) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[character] ??
      character,
  );
}

export const AUTH_CSS = `/* SPDX-License-Identifier: GPL-3.0-or-later */
:root { color-scheme: light dark; font-family: system-ui, sans-serif; }
body { margin: 0; background: #f4f5f7; color: #1c1f23; }
main { max-width: 46rem; margin: 3rem auto; padding: 2rem; background: #fff; border-radius: 0.75rem; box-shadow: 0 0.5rem 2rem rgba(0, 0, 0, 0.08); }
h1 { margin-top: 0; font-size: 1.75rem; }
p, li { line-height: 1.5; }
button { font: inherit; padding: 0.65rem 1rem; margin: 0.25rem 0.5rem 0.25rem 0; border: 0; border-radius: 0.4rem; background: #174a8b; color: #fff; cursor: pointer; }
button.secondary { background: #5b6470; }
button.danger { background: #9c2b2b; }
button:focus-visible, input:focus-visible { outline: 3px solid #e2a100; outline-offset: 2px; }
input { font: inherit; padding: 0.55rem; width: 100%; max-width: 24rem; border: 1px solid #88919d; border-radius: 0.35rem; box-sizing: border-box; }
label { display: block; margin-top: 1rem; font-weight: 600; }
code { word-break: break-all; }
section { margin-top: 2rem; }
.list-item { padding: 0.75rem 0; border-top: 1px solid #d7dbe0; }
.status { min-height: 1.5rem; margin-top: 1rem; }
@media (prefers-color-scheme: dark) {
  body { background: #111418; color: #e8ebef; }
  main { background: #1b2027; box-shadow: none; }
  .list-item { border-color: #343b45; }
}`;

export const AUTH_SCRIPT = `/* SPDX-License-Identifier: GPL-3.0-or-later */
function setAuthStatus(message) {
  document.querySelectorAll('[data-auth-status]').forEach(function (element) {
    element.textContent = message;
  });
}

function toBase64Url(buffer) {
  var bytes = new Uint8Array(buffer);
  var binary = '';
  for (var index = 0; index < bytes.length; index += 1) {
    binary += String.fromCharCode(bytes[index]);
  }
  return btoa(binary).replace(/\\+/g, '-').replace(/\\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(value) {
  var base64 = value.replace(/-/g, '+').replace(/_/g, '/');
  var padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
  var binary = atob(padded);
  var bytes = new Uint8Array(binary.length);
  for (var index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes.buffer;
}

async function postJson(url, value) {
  var response = await fetch(url, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(value),
  });
  var result = {};
  try {
    result = await response.json();
  } catch (error) {
    result = {};
  }
  if (!response.ok) {
    throw new Error(typeof result.error === 'string' ? result.error : 'Request failed.');
  }
  return result;
}

function creationOptions(options) {
  return Object.assign({}, options, {
    challenge: fromBase64Url(options.challenge),
    user: Object.assign({}, options.user, { id: fromBase64Url(options.user.id) }),
    excludeCredentials: (options.excludeCredentials || []).map(function (credential) {
      return Object.assign({}, credential, { id: fromBase64Url(credential.id) });
    }),
  });
}

function requestOptions(options) {
  return Object.assign({}, options, {
    challenge: fromBase64Url(options.challenge),
    allowCredentials: (options.allowCredentials || []).map(function (credential) {
      return Object.assign({}, credential, { id: fromBase64Url(credential.id) });
    }),
  });
}

function registrationResponseJson(credential) {
  var response = credential.response;
  var json = {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      attestationObject: toBase64Url(response.attestationObject),
      transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    },
  };
  if (credential.authenticatorAttachment) {
    json.authenticatorAttachment = credential.authenticatorAttachment;
  }
  return json;
}

function authenticationResponseJson(credential) {
  var response = credential.response;
  var json = {
    id: credential.id,
    rawId: toBase64Url(credential.rawId),
    type: credential.type,
    clientExtensionResults: credential.getClientExtensionResults(),
    response: {
      clientDataJSON: toBase64Url(response.clientDataJSON),
      authenticatorData: toBase64Url(response.authenticatorData),
      signature: toBase64Url(response.signature),
    },
  };
  if (response.userHandle && response.userHandle.byteLength > 0) {
    json.response.userHandle = toBase64Url(response.userHandle);
  }
  if (credential.authenticatorAttachment) {
    json.authenticatorAttachment = credential.authenticatorAttachment;
  }
  return json;
}

async function createPasskey(options) {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('This browser does not support passkeys.');
  }
  var credential = await navigator.credentials.create({ publicKey: creationOptions(options) });
  if (!(credential instanceof PublicKeyCredential)) {
    throw new Error('Passkey registration was cancelled.');
  }
  return registrationResponseJson(credential);
}

async function getPasskey(options) {
  if (!window.PublicKeyCredential || !navigator.credentials) {
    throw new Error('This browser does not support passkeys.');
  }
  var credential = await navigator.credentials.get({ publicKey: requestOptions(options) });
  if (!(credential instanceof PublicKeyCredential)) {
    throw new Error('Passkey sign-in was cancelled.');
  }
  return authenticationResponseJson(credential);
}

function safeReturnTo() {
  var value = new URLSearchParams(window.location.search).get('returnTo') || '/account';
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\\\')) {
    return '/account';
  }
  return value;
}

document.querySelectorAll('form[data-passkey-registration]').forEach(function (form) {
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    void (async function () {
      var data = new FormData(form);
      var token = String(data.get('token') || '');
      var displayName = String(data.get('displayName') || '').trim();
      try {
        setAuthStatus('Preparing passkey registration...');
        var begin = await postJson('/api/auth/register/options', { token: token, displayName: displayName });
        var response = await createPasskey(begin.options);
        await postJson('/api/auth/register/verify', {
          token: token,
          displayName: displayName,
          challengeId: begin.challengeId,
          response: response,
        });
        window.location.assign('/account');
      } catch (error) {
        setAuthStatus(error instanceof Error ? error.message : 'Passkey registration failed.');
      }
    })();
  });
});

document.querySelectorAll('[data-passkey-login]').forEach(function (button) {
  button.addEventListener('click', function () {
    void (async function () {
      try {
        setAuthStatus('Preparing passkey sign-in...');
        var begin = await postJson('/api/auth/login/options', {});
        var response = await getPasskey(begin.options);
        await postJson('/api/auth/login/verify', { challengeId: begin.challengeId, response: response });
        window.location.assign(safeReturnTo());
      } catch (error) {
        setAuthStatus(error instanceof Error ? error.message : 'Passkey sign-in failed.');
      }
    })();
  });
});

document.querySelectorAll('[data-add-passkey]').forEach(function (button) {
  button.addEventListener('click', function () {
    void (async function () {
      try {
        setAuthStatus('Preparing additional passkey...');
        var begin = await postJson('/api/auth/credentials/options', {});
        var response = await createPasskey(begin.options);
        await postJson('/api/auth/credentials/verify', {
          challengeId: begin.challengeId,
          response: response,
        });
        window.location.reload();
      } catch (error) {
        setAuthStatus(error instanceof Error ? error.message : 'Passkey could not be added.');
      }
    })();
  });
});

document.querySelectorAll('[data-revoke-credential]').forEach(function (button) {
  button.addEventListener('click', function () {
    void (async function () {
      try {
        await postJson('/api/auth/credentials/revoke', {
          credentialId: button.dataset.revokeCredential || '',
        });
        window.location.reload();
      } catch (error) {
        setAuthStatus(error instanceof Error ? error.message : 'Passkey could not be revoked.');
      }
    })();
  });
});

document.querySelectorAll('[data-revoke-authorization]').forEach(function (button) {
  button.addEventListener('click', function () {
    void (async function () {
      try {
        await postJson('/api/auth/authorizations/revoke', {
          grantId: button.dataset.revokeAuthorization || '',
        });
        window.location.reload();
      } catch (error) {
        setAuthStatus(error instanceof Error ? error.message : 'Authorization could not be revoked.');
      }
    })();
  });
});

document.querySelectorAll('[data-logout]').forEach(function (button) {
  button.addEventListener('click', function () {
    void (async function () {
      try {
        await postJson('/api/auth/logout', {});
        window.location.assign('/login');
      } catch (error) {
        setAuthStatus(error instanceof Error ? error.message : 'Sign-out failed.');
      }
    })();
  });
});`;

export function renderAuthPage(title: string, content: string): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex,nofollow">
<title>${escapeHtml(title)} – Bible MCP</title>
<link rel="stylesheet" href="/auth.css">
<script src="/auth.js" defer></script>
</head>
<body>
<main>
${content}
<p class="status" role="status" aria-live="polite" data-auth-status></p>
</main>
</body>
</html>`;
}

export function renderLoginPage(): string {
  return renderAuthPage(
    'Sign in',
    '<h1>Sign in</h1><p>Sign in with a passkey to authorize an MCP client or manage your account.</p><button type="button" data-passkey-login>Sign in with passkey</button>',
  );
}

export function renderInviteInvalidPage(): string {
  return renderAuthPage(
    'Invitation invalid',
    '<h1>Invitation invalid or expired</h1><p>This invitation cannot be used. Ask the administrator for a new invitation link.</p>',
  );
}

export function renderInvitePage(token: string): string {
  return renderAuthPage(
    'Set up account',
    `<h1>Set up account</h1><p>This invitation can be used once for 24 hours.</p><form data-passkey-registration><input type="hidden" name="token" value="${escapeHtml(token)}"><label for="displayName">Display name</label><input id="displayName" name="displayName" required maxlength="100" autocomplete="name"><button type="submit">Create passkey</button></form>`,
  );
}

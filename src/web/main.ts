import { ApiClient, ApiError } from './api-client';
import { busy, friendlyError, h, message } from './dom';
import { icon } from './icons';
import { SessionTimer } from './session-timer';
import { SessionView } from './session-view';

const element = (id: string): HTMLElement => {
  const found = document.getElementById(id);
  if (found === null) {
    throw new Error(`Missing #${id}`);
  }
  return found;
};

const toBase64Url = (buffer: ArrayBuffer): string => {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
};

const fromBase64Url = (value: string): ArrayBuffer => {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/');
  const binary = atob(padded + '='.repeat((4 - (padded.length % 4)) % 4));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes.buffer;
};

/** Opens another page of the app; paths are relative to the stage's <base href>. */
const goTo = (page: '' | 'experiment', signedOut = false): void => {
  const url = new URL(page, document.baseURI);
  if (signedOut) {
    url.searchParams.set('signed-out', '1');
  }
  window.location.replace(url.href);
};

const showExperiment = async (root: HTMLElement): Promise<void> => {
  const api = new ApiClient(() => {
    goTo('', true);
  });
  const view = new SessionView(root, api, new SessionTimer(element('timer')), {
    onSignedOut: (timedOut) => {
      goTo('', timedOut);
    },
  });
  element('brand').addEventListener('click', (event) => {
    event.preventDefault();
    void view.leave();
  });
  try {
    await view.load();
  } catch (error) {
    if (error instanceof ApiError && error.status === 401) {
      return;
    }
    const retry = h('button', { type: 'button' }, icon('restart'), 'Try again');
    retry.addEventListener('click', () => {
      window.location.reload();
    });
    root.replaceChildren(
      message('fail', error instanceof Error ? error.message : 'Could not load the experiment.'),
      h('div', { class: 'button-row' }, retry),
    );
  }
};

interface PasskeyOptionsResponse {
  readonly challenge: string;
  readonly challengeToken: string;
  readonly rpId: string;
  readonly allowCredentials: readonly { readonly id: string; readonly type: 'public-key' }[];
  readonly userVerification: UserVerificationRequirement;
  readonly timeout: number;
}

const showLogin = (root: HTMLElement): void => {
  const api = new ApiClient();
  const username = h('input', {
    id: 'username',
    autocomplete: 'username webauthn',
    autocapitalize: 'none',
    spellcheck: 'false',
    required: '',
  });
  const password = h('input', {
    id: 'password',
    type: 'password',
    autocomplete: 'current-password',
    required: '',
  });
  const totp = h('input', {
    id: 'totp',
    type: 'text',
    inputmode: 'numeric',
    autocomplete: 'one-time-code',
    pattern: '[0-9]{6}',
    maxlength: '6',
    placeholder: '6-digit code',
  });
  const totpRow = h('div', { hidden: '' }, h('label', { for: 'totp' }, 'Authenticator code'), totp);
  const submit = h('button', { type: 'submit' }, 'Sign in', icon('arrow'));
  const passkeyBtn = h(
    'button',
    {
      type: 'button',
      class: 'secondary',
      title: 'Use Apple Passwords, Face ID, Touch ID, or another passkey',
    },
    icon('lock'),
    'Sign in with passkey',
  );
  const status = h(
    'div',
    {},
    new URLSearchParams(window.location.search).has('signed-out')
      ? message('info', 'You have been signed out. Please sign in again.')
      : null,
  );
  const supportsPasskeys =
    typeof window.PublicKeyCredential !== 'undefined' &&
    typeof navigator.credentials !== 'undefined';

  const verifyPasskeyAssertion = async (
    assertion: PublicKeyCredential,
    challengeToken: string,
  ): Promise<void> => {
    const response = assertion.response as AuthenticatorAssertionResponse;
    await api.post('api/login/passkey/verify', {
      challengeToken,
      credentialId: toBase64Url(assertion.rawId),
      clientDataJSON: toBase64Url(response.clientDataJSON),
      authenticatorData: toBase64Url(response.authenticatorData),
      signature: toBase64Url(response.signature),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    });
    goTo('experiment');
  };

  let conditionalAbort: AbortController | undefined;
  const startConditionalPasskey = async (): Promise<void> => {
    if (!supportsPasskeys) return;
    const checker = (
      window.PublicKeyCredential as unknown as {
        isConditionalMediationAvailable?: () => Promise<boolean>;
      }
    ).isConditionalMediationAvailable;
    if (typeof checker !== 'function' || !(await checker().catch(() => false))) {
      return;
    }
    conditionalAbort = new AbortController();
    try {
      const opts = await api.post<PasskeyOptionsResponse>('api/login/passkey/options', {});
      const assertion = (await navigator.credentials.get({
        mediation: 'conditional',
        signal: conditionalAbort.signal,
        publicKey: {
          challenge: fromBase64Url(opts.challenge),
          rpId: opts.rpId,
          timeout: opts.timeout,
          userVerification: opts.userVerification,
          allowCredentials: [],
        },
      })) as PublicKeyCredential | null;
      if (assertion !== null) {
        await verifyPasskeyAssertion(assertion, opts.challengeToken);
      }
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        return;
      }
      status.replaceChildren(
        message('fail', friendlyError(error, 'We could not sign in with that passkey.')),
      );
    }
  };
  void startConditionalPasskey();

  const form = h(
    'form',
    { class: 'card login', novalidate: '' },
    h('h2', {}, 'Sign in'),
    h('label', { for: 'username' }, 'Username'),
    username,
    h('label', { for: 'password' }, 'Password'),
    password,
    totpRow,
    h('div', { class: 'button-row' }, submit, supportsPasskeys ? passkeyBtn : null),
    status,
  );

  passkeyBtn.addEventListener('click', () => {
    conditionalAbort?.abort();
    conditionalAbort = undefined;
    void busy(passkeyBtn, 'Checking passkey...', async () => {
      try {
        const opts = await api.post<PasskeyOptionsResponse>('api/login/passkey/options', {
          username: username.value.trim(),
        });
        const assertion = (await navigator.credentials.get({
          publicKey: {
            challenge: fromBase64Url(opts.challenge),
            rpId: opts.rpId,
            timeout: opts.timeout,
            userVerification: opts.userVerification,
            allowCredentials: opts.allowCredentials.map((item) => ({
              type: item.type,
              id: fromBase64Url(item.id),
            })),
          },
        })) as PublicKeyCredential | null;
        if (assertion === null) {
          throw new Error('Passkey sign-in was cancelled. Please try again.');
        }
        await verifyPasskeyAssertion(assertion, opts.challengeToken);
      } catch (error) {
        status.replaceChildren(
          message('fail', friendlyError(error, 'We could not sign in with that passkey.')),
        );
      }
    });
  });

  form.addEventListener('submit', (event) => {
    event.preventDefault();
    conditionalAbort?.abort();
    conditionalAbort = undefined;
    void busy(submit, 'Signing in...', async () => {
      try {
        const code = totp.value.trim();
        await api.post('api/login', {
          username: username.value,
          password: password.value,
          ...(code === '' ? {} : { totpCode: code }),
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        password.value = '';
        totp.value = '';
        goTo('experiment');
      } catch (error) {
        const isMfaPrompt = error instanceof ApiError && error.mfaRequired;
        if (isMfaPrompt) {
          totpRow.removeAttribute('hidden');
          totp.focus();
        }
        status.replaceChildren(
          message(
            isMfaPrompt ? 'info' : 'fail',
            friendlyError(
              error,
              'We could not sign you in. Please check your details and try again.',
            ),
          ),
        );
        if (!isMfaPrompt) {
          form.classList.remove('shake');
          requestAnimationFrame(() => {
            form.classList.add('shake');
          });
        }
      }
    });
  });
  root.replaceChildren(
    h(
      'div',
      { class: 'login-page' },
      h(
        'div',
        { class: 'hero' },
        h('img', {
          src: 'assets/hero.svg',
          alt: 'Test tubes changing colour from blue to brick red as amylase activity rises',
          width: '360',
          height: '230',
        }),
        h('h1', {}, 'Amylase ', h('span', { class: 'gradient-text' }, 'Sensor')),
        h(
          'p',
          {},
          'Colorimetric amylase measurements from your phone camera - calibrated, compared and reported in one place.',
        ),
      ),
      form,
    ),
  );
  username.focus();
};

/** Shown with status 403 when this device is blocked or blacklisted. */
const showBlocked = (root: HTMLElement): void => {
  const detail = document.body.dataset.detail ?? '';
  const minutes = /^minutes:(\d+)$/.exec(detail)?.[1];
  const retry = h('button', { type: 'button', class: 'secondary' }, icon('restart'), 'Try again');
  retry.addEventListener('click', () => {
    window.location.reload();
  });
  root.replaceChildren(
    h(
      'section',
      { class: 'card blocked' },
      h('div', { class: 'blocked-icon' }, icon('lock')),
      h('h1', {}, minutes === undefined ? 'This device is blocked' : 'Too many attempts'),
      h(
        'p',
        { class: 'lead' },
        minutes === undefined
          ? 'Access from this device has been blocked permanently after repeated failed sign-ins or unsafe uploads. Ask the administrator to restore access.'
          : `Access from this device is paused for ${minutes} minute${minutes === '1' ? '' : 's'} after repeated failed sign-ins or unsafe uploads. Further attempts may block this device permanently.`,
      ),
      minutes === undefined ? null : h('div', { class: 'button-row' }, retry),
    ),
  );
};

const root = element('app');
const page = document.body.dataset.page;
if (page === 'experiment') {
  void showExperiment(root);
} else if (page === 'blocked') {
  showBlocked(root);
} else {
  showLogin(root);
}

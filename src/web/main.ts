import { ApiClient, ApiError } from './api-client';
import { busy, h, message } from './dom';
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

const showLogin = (root: HTMLElement): void => {
  const api = new ApiClient();
  const username = h('input', {
    id: 'username',
    autocomplete: 'username',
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
  const submit = h('button', { type: 'submit' }, 'Sign in', icon('arrow'));
  const status = h(
    'div',
    {},
    new URLSearchParams(window.location.search).has('signed-out')
      ? message('info', 'You have been signed out. Please sign in again.')
      : null,
  );
  const form = h(
    'form',
    { class: 'card login', novalidate: '' },
    h('h2', {}, 'Sign in'),
    h('label', { for: 'username' }, 'Username'),
    username,
    h('label', { for: 'password' }, 'Password'),
    password,
    h('div', { class: 'button-row' }, submit),
    status,
  );
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    void busy(submit, 'Signing in...', async () => {
      try {
        await api.post('api/login', {
          username: username.value,
          password: password.value,
          timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        });
        password.value = '';
        goTo('experiment');
      } catch (error) {
        status.replaceChildren(
          message('fail', error instanceof Error ? error.message : 'Sign-in failed.'),
        );
        form.classList.remove('shake');
        requestAnimationFrame(() => {
          form.classList.add('shake');
        });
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

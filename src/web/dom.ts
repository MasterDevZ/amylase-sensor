import { icon } from './icons';

type Child = Node | string | null | undefined | false;

/** Creates an element; string children become text nodes, so user data is never parsed as HTML. */
export const h = <K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attributes: Readonly<Record<string, string | undefined>> = {},
  ...children: Child[]
): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes)) {
    if (value !== undefined) {
      element.setAttribute(name, value);
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      element.append(child);
    }
  }
  return element;
};

export const clear = (element: Element): void => {
  element.replaceChildren();
};

export const message = (kind: 'info' | 'warn' | 'fail', text: string): HTMLElement =>
  h(
    'div',
    { class: `message ${kind}`, role: kind === 'fail' ? 'alert' : 'status' },
    icon(kind === 'info' ? 'info' : 'alert'),
    h('span', {}, text),
  );

export const friendlyError = (error: unknown, fallback: string): string => {
  if (!(error instanceof Error)) {
    return fallback;
  }
  switch (error.name) {
    case 'NotAllowedError':
    case 'AbortError':
      return 'Passkey prompt was cancelled or timed out. Please try again.';
    case 'InvalidStateError':
      return 'That passkey is already saved on this device.';
    case 'NotSupportedError':
    case 'SecurityError':
      return 'Passkeys are not available on this device or browser. Please use your username, password, and 6-digit code.';
    default:
      return error.message.trim() === '' ? fallback : error.message;
  }
};

export const busy = async <T>(
  button: HTMLButtonElement,
  label: string,
  action: () => Promise<T>,
): Promise<T> => {
  const original = [...button.childNodes];
  button.disabled = true;
  button.replaceChildren(h('span', { class: 'spinner', 'aria-hidden': 'true' }), label);
  try {
    return await action();
  } finally {
    button.disabled = false;
    button.replaceChildren(...original);
  }
};

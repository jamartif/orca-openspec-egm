import type { Locale } from './protocol.ts';

export function resolveLocale(raw: unknown): Locale {
  return typeof raw === 'string' && raw.trim().toLowerCase().startsWith('es') ? 'es' : 'en';
}

export interface StatusBarPresentation {
  visible: boolean;
  text: string;
  tooltip: string;
}

export function statusBarPresentation(count: number, locale: Locale): StatusBarPresentation {
  const safe = Math.max(0, Math.trunc(count));
  if (safe === 0) {
    return {
      visible: false,
      text: locale === 'es' ? 'OpenSpec EGM' : 'OpenSpec EGM',
      tooltip:
        locale === 'es'
          ? 'Cambios de OpenSpec esperando una decisión'
          : 'OpenSpec changes waiting for a decision',
    };
  }
  if (locale === 'es') {
    return {
      visible: true,
      text: safe === 1 ? '1 pendiente' : `${safe} pendientes`,
      tooltip: 'Cambios de OpenSpec esperando una decisión',
    };
  }
  return {
    visible: true,
    text: safe === 1 ? '1 pending' : `${safe} pending`,
    tooltip: 'OpenSpec changes waiting for a decision',
  };
}

export type NotificationEvent =
  | { type: 'round'; change: string; findings: number; complete?: boolean }
  | { type: 'drift'; target: string; differences: number; failed?: number };

export interface NotificationText {
  title: string;
  body: string;
}

function differencesText(count: number, locale: Locale): string {
  if (locale === 'es') {
    if (count === 0) return 'Sin diferencias';
    return count === 1 ? '1 diferencia' : `${count} diferencias`;
  }
  if (count === 0) return 'No differences';
  return count === 1 ? '1 difference' : `${count} differences`;
}

export function notificationText(event: NotificationEvent, locale: Locale): NotificationText {
  if (event.type === 'round') {
    const findings = Math.max(0, Math.trunc(event.findings));
    const incomplete = event.complete === false;
    if (locale === 'es') {
      return {
        title: `${incomplete ? 'Revisión incompleta' : 'Revisión terminada'}: ${event.change}`,
        body: findings === 1 ? '1 hallazgo por decidir' : `${findings} hallazgos por decidir`,
      };
    }
    return {
      title: `${incomplete ? 'Review incomplete' : 'Review finished'}: ${event.change}`,
      body: findings === 1 ? '1 finding to decide' : `${findings} findings to decide`,
    };
  }
  const differences = Math.max(0, Math.trunc(event.differences));
  const failed = Math.max(0, Math.trunc(event.failed ?? 0));
  const parts: string[] = [];
  if (differences > 0 || failed === 0) {
    parts.push(differencesText(differences, locale));
  }
  if (failed > 0) {
    parts.push(
      locale === 'es'
        ? failed === 1
          ? '1 capacidad sin comparar'
          : `${failed} capacidades sin comparar`
        : failed === 1
          ? '1 capability not compared'
          : `${failed} capabilities not compared`,
    );
  }
  const body = parts.join(' · ');
  if (locale === 'es') {
    return {
      title: `Comparación terminada: ${event.target}`,
      body,
    };
  }
  return {
    title: `Comparison finished: ${event.target}`,
    body,
  };
}

export interface Notifier {
  notify(title: string, body: string): Promise<boolean>;
}

export async function notifyEvent(
  notifier: Notifier,
  locale: Locale,
  event: NotificationEvent,
): Promise<boolean> {
  const text = notificationText(event, locale);
  try {
    return await notifier.notify(text.title, text.body);
  } catch {
    return false;
  }
}

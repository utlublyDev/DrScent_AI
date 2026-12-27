import { buildChips } from '@drscent/ai';

/**
 * Everything the widget says that the model does not.
 *
 * Greeting, section labels and OTP copy are deterministic: the same words every time, in the
 * visitor's language, so a broken model can never turn the first screen of the shop into
 * nonsense - and so the copy can be reviewed like any other UI string.
 */

export function greetingFor(locale: 'ar' | 'en'): string {
  return locale === 'ar'
    ? 'أهلاً وسهلاً فيك في دكتور سينت. كيف أقدر أساعدك اليوم؟'
    : 'Welcome to Dr. Scent. How can I help you today?';
}

export function greetingChips(locale: 'ar' | 'en'): string[] {
  return buildChips('greeting', locale, 'WEB');
}

/** Copy for the WhatsApp OTP a web visitor receives when linking their number. */
export function phoneLinkCodeText(code: string, minutes: number): string {
  return [
    `كود ربط حسابك في موقع دكتور سينت: ${code}`,
    `صالح لمدة ${minutes} دقائق. لا تشاركه مع أي شخص.`,
    '',
    `Your Dr. Scent website link code: ${code}`,
    `Valid for ${minutes} minutes. Never share it.`,
  ].join('\n');
}

export function emailCodeSentText(locale: 'ar' | 'en', minutes: number, reused: boolean): string {
  if (locale === 'ar') {
    return reused
      ? 'أرسلنا لك كود قبل شوي — استخدم آخر كود وصلك.'
      : `أرسلنا كود تحقق مكوّن من ٦ أرقام على بريدك. اكتبه خلال ${minutes} دقيقة.`;
  }
  return reused
    ? 'I sent you a code a moment ago - use the most recent one.'
    : `I sent a 6-digit code to your email. Enter it within ${minutes} minutes.`;
}

/** Deliberately identical whether or not the number has an account (no existence oracle). */
export function phoneCodeSentText(locale: 'ar' | 'en'): string {
  return locale === 'ar'
    ? 'لو هذا الرقم مسجّل عندنا، بيوصلك كود تحقق على واتساب خلال لحظات.'
    : 'If that number has an account with us, a verification code will arrive on WhatsApp shortly.';
}

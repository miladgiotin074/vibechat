import { ShieldAlert } from 'lucide-react';
import { motion } from 'motion/react';
import { lazy, Suspense, useState } from 'react';
import { Button, GlowBackground } from '@/ui/kit';

/** Lazily, like every other screen: the Telegram login is a bundle of its own and most launches never need it. */
const Verify = lazy(() => import('@/screens/verify/Verify'));

/**
 * The wall an account meets when the Telegram session its «تأیید حساب» rested on stops working —
 * they logged out of it, revoked it, or the account is gone. Nothing else in the app opens until
 * they verify again (the server answers every other request with `reverify_required`), so this is
 * not a screen with a way out: one button, and it leads to the Telegram login.
 *
 * It says why first. Landing straight on a phone-number form, in an app someone has already signed
 * into, reads like something has gone wrong — or like a trick.
 */
export function Reverify() {
  const [started, setStarted] = useState(false);
  if (started) {
    return (
      <Suspense fallback={<Loading />}>
        <Verify />
      </Suspense>
    );
  }
  return (
    <div className="relative flex h-full flex-col bg-night px-7 pb-[calc(20px+var(--safe-bottom))] pt-[calc(28px+var(--safe-top))]">
      <GlowBackground intensity={0.45} />
      <motion.div
        className="relative flex min-h-0 flex-1 flex-col items-center justify-center text-center"
        initial={{ opacity: 0, y: 14 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 360, damping: 30 }}
      >
        <div className="relative grid size-24 place-items-center">
          <span className="absolute inset-0 rounded-full bg-gold/20 blur-xl" />
          <span className="relative grid size-20 place-items-center rounded-full bg-gold/15 text-gold ring-1 ring-gold/30">
            <ShieldAlert className="size-10" strokeWidth={2.2} />
          </span>
        </div>
        <h1 className="mt-6 text-[22px] font-extrabold text-ink">حسابت رو دوباره تأیید کن</h1>
        <p className="mt-3 max-w-[300px] text-[14.5px] leading-7 text-muted">
          نشست تلگرامی که حسابت با آن تأیید شده بود دیگه کار نمی‌کنه؛ معمولاً یعنی از همان نشست در تلگرام خارج شدی یا لغوش کردی.
        </p>
        <div className="mt-6 w-full max-w-[340px] rounded-[22px] border border-line bg-surface-2 px-4 py-3.5 text-right">
          <p className="text-[13.5px] font-bold text-ink">تا تأیید نکنی، بقیهٔ برنامه باز نمی‌شه</p>
          <p className="mt-1 text-[13px] leading-6 text-muted">
            گفتگوها و پیام‌هات سر جایشان هستند و با تأیید دوباره همه‌چیز برمی‌گرده. این یک بار طول می‌کشه، نه هر بار.
          </p>
        </div>
      </motion.div>
      <Button className="relative w-full" onClick={() => setStarted(true)}>
        تأیید حساب
      </Button>
    </div>
  );
}

function Loading() {
  return (
    <div className="flex h-full items-center justify-center bg-night">
      <span className="h-8 w-8 animate-spin rounded-full border-2 border-white/15 border-t-white" />
    </div>
  );
}

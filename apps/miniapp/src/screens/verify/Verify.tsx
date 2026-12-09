import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ShieldCheck } from 'lucide-react';
import { motion } from 'motion/react';
import { useEffect, useState } from 'react';
import { api } from '@/api/client';
import { keys, setMe, useMe } from '@/api/queries';
import { nav, useBackHandler } from '@/store/nav';
import { haptic, setMiniAppChrome } from '@/telegram/tg';
import { TgVerifyLogin } from '@/verify-tg/components/login/LoginApp';
import '@/verify-tg/login.css';
import { Button, EmptyState } from '@/ui/kit';

/**
 * «تأیید حساب». The screen is the Telegram phone login itself — no app chrome around it.
 * A successful login whose telegram id matches this account sets `users.verified`.
 */
export default function Verify() {
  const meQ = useMe();
  const me = meQ.data;
  const qc = useQueryClient();
  const cfg = useQuery({
    queryKey: ['verification', 'telegram'],
    queryFn: () => api.get<{ enabled: boolean }>('/v1/verification/telegram'),
    staleTime: 60_000,
  });

  const [celebrating, setCelebrating] = useState(false);

  const finish = () => nav.pop();

  const onVerified = () => {
    setCelebrating(true);
    haptic.success();
    // also clears the wall an account sees when its Telegram session had broken
    if (me) setMe({ ...me, verified: true, reverifyRequired: false });
    void qc.invalidateQueries({ queryKey: keys.me });
    void meQ.refetch();
  };

  const showTelegramLogin = Boolean(me && !me.verified && cfg.data?.enabled && !celebrating);

  useBackHandler(celebrating, () => {});

  useEffect(() => {
    setMiniAppChrome(celebrating ? 'app' : 'telegramLogin');
    return () => setMiniAppChrome('app');
  }, [celebrating]);

  if (celebrating) return <VerifiedDone onDone={finish} />;

  if (showTelegramLogin) {
    return (
      <div className="h-full min-h-0 bg-white text-[#1a1d21]">
        <TgVerifyLogin onSuccess={onVerified} />
      </div>
    );
  }

  return (
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 overflow-y-auto">
        {me?.verified ? (
          <EmptyState emoji="✅" title="حسابت تأیید شده" subtitle="می‌تونی بدون محدودیت گفتگو کنی." />
        ) : cfg.isLoading || !me ? (
          <div className="flex h-full items-center justify-center">
            <span className="h-8 w-8 animate-spin rounded-full border-2 border-white/15 border-t-white" />
          </div>
        ) : (
          <EmptyState
            emoji="⚙️"
            title="تأیید حساب"
            subtitle="سرویس تأیید هنوز روی سرور پیکربندی نشده. TELEGRAM_API_ID و TELEGRAM_API_HASH را در env سرور بگذار."
          />
        )}
      </div>
    </div>
  );
}

function VerifiedDone({ onDone }: { onDone: () => void }) {
  return (
    <div className="flex h-full flex-col bg-night px-6 pb-[calc(20px+var(--safe-bottom))] pt-[calc(28px+var(--safe-top))]">
      <motion.div
        className="flex min-h-0 flex-1 flex-col items-center justify-center text-center"
        initial={{ opacity: 0, y: 16 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ type: 'spring', stiffness: 380, damping: 30 }}
      >
        <div className="relative grid size-24 place-items-center">
          <span className="absolute inset-0 rounded-full bg-mint/20 blur-xl" />
          <span className="relative grid size-20 place-items-center rounded-full bg-mint/15 text-mint ring-1 ring-mint/30">
            <ShieldCheck className="size-10" strokeWidth={2.2} />
          </span>
        </div>
        <h1 className="mt-6 text-[22px] font-extrabold text-ink">تأیید حساب انجام شد</h1>
        <p className="mt-2 max-w-[280px] text-[14.5px] leading-7 text-muted">حسابت تأیید شد و می‌تونی بدون محدودیت گفتگو کنی.</p>

        <div className="mt-6 w-full max-w-[340px] space-y-3 text-right">
          <div className="rounded-[22px] border border-gold/30 bg-gold/[0.1] px-4 py-3.5">
            <p className="text-[13.5px] font-bold text-ink">از حساب تلگرامت خارج نشو</p>
            <p className="mt-1 text-[13px] leading-6 text-ink/80">
              اگر از همین نشست تلگرام خارج شی، حسابت توی ربات مسدود می‌شه.
            </p>
          </div>
          <div className="rounded-[22px] border border-line bg-surface-2 px-4 py-3.5">
            <p className="text-[13.5px] font-bold text-ink">چرا تأیید حساب؟</p>
            <p className="mt-1 text-[13px] leading-6 text-muted">
              فقط برای اینکه اکانت فیک و ربات وارد برنامه نشه. کار دیگه‌ای با حساب تلگرامت نداریم.
            </p>
          </div>
        </div>
      </motion.div>
      <Button className="w-full" onClick={onDone}>
        متوجه شدم
      </Button>
    </div>
  );
}

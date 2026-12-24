import { getTranslations } from 'next-intl/server';
import StartButton from '@/components/landing/StartButton';
import Welcome from '@/components/landing/Welcome';

export default async function Home() {
  const t = await getTranslations('home');
  return (
    <Welcome
      start={<StartButton label={t('actions.start')} errorLabel={t('actions.startFailed')} />}
    />
  );
}

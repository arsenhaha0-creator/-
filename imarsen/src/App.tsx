import { useTelegramWebApp } from '@/hooks/useTelegramWebApp';
import RatePage from '@/pages/RatePage';

/**
 * Сайт — только страница /rate, которую бот открывает кнопкой внутри Telegram
 * (оплаченный рейтинг или рейт талона у админа). Данные она получает от сервера
 * только по подписанному Telegram initData и только после оплаты.
 *
 * Лендинг с бесплатным сканом камерой (pages/Home, components/TryDemo) больше
 * не показывается: он отдавал рейтинг бесплатно любому, кто открыл ссылку.
 * Код оставлен в репозитории — вернуть можно, подключив Home здесь обратно.
 */
export default function App() {
  useTelegramWebApp();
  if (window.location.pathname.startsWith('/rate')) return <RatePage />;
  return <BotOnlyScreen />;
}

function BotOnlyScreen() {
  return (
    <div className="flex min-h-screen flex-col items-center justify-center bg-[#05060a] px-6 text-center text-white">
      <h1 className="text-3xl font-semibold tracking-tight">ИИ-рейтинг внешности</h1>
      <p className="mt-4 max-w-xs text-sm leading-relaxed text-gray-400">
        Рейтинг доступен только в Telegram-боте. Пришли фото, оплати — и разбор откроется прямо в Telegram.
      </p>
      <a
        href="https://t.me/imarsenbot"
        className="mt-8 rounded-full bg-white px-6 py-3 text-sm font-semibold text-black"
      >
        Открыть @imarsenbot
      </a>
    </div>
  );
}

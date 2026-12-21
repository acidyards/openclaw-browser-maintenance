# openclaw-browser-maintenance

[English version](README.md)

**Браузер OpenClaw остаётся быстрым и стабильным при круглосуточной автоматизации, а запущенные задачи не срываются.**

Если агент круглые сутки работает с браузером OpenClaw (через `openclaw browser`, CDP, парсеры или наблюдатели за страницами), профиль постепенно забивается кэшем, service worker'ами и хранилищем. Через несколько дней страницы грузятся медленно, вызовы CDP не укладываются в таймауты, вкладки зависают. Перезапуск это лечит, но если перезапустить браузер посреди задачи, задача сорвётся.

`browser_maintenance.mjs` выбирает безопасный момент. Он ставит диспетчер на паузу и ждёт, пока закончатся идущие задачи. Затем останавливает браузер, чистит профиль (только кэш или полностью), запускает его снова и ждёт готовности CDP. Даже после сбоя скрипт **всегда** возвращает браузер в рабочее состояние и снимает паузу.

```bash
node skills/openclaw-browser-maintenance/scripts/browser_maintenance.mjs --config maintenance.json --dry-run
```

- Пресеты: `cache` (по умолчанию, логины на сайтах сохраняются) и `full` (удаляются и cookies, и хранилище).
- Защиты: блокировка от параллельного запуска, проверка интервала, отсрочка, пока работают воркеры или `busyCommand` сообщает о занятости, автоочистка зависшей паузы, удаление только внутри профиля.
- Нужны Node 22+ и `openclaw` CLI, зависимостей нет. Работает на macOS и Linux.
- Подробная инструкция для агента лежит в [SKILL.md](skills/openclaw-browser-maintenance/SKILL.md).

## Другие инструменты для OpenClaw

- [openclaw-telegram-triggers](https://github.com/acidyards/openclaw-telegram-triggers): запуск скриптов по сообщениям Telegram-канала и slash-командам без токенов LLM
- [openclaw-browser-maintenance](https://github.com/acidyards/openclaw-browser-maintenance): плановый перезапуск и очистка браузера OpenClaw без срыва задач
- [openclaw-risk-governor](https://github.com/acidyards/openclaw-risk-governor): дневной и недельный лимиты убытка и kill-switch для торговых агентов и агентов ставок
- [openclaw-token-audit](https://github.com/acidyards/openclaw-token-audit): ищет, на что агент тратит токены, когда простаивает
- [openclaw-mac-mini-server](https://github.com/acidyards/openclaw-mac-mini-server): проверка Mac, на котором OpenClaw работает круглосуточно

## Лицензия

MIT-0

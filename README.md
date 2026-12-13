# Домашняя аптечка — навык для OpenClaw

```
openclaw skills install git:bouvens/openclaw-pharmacy
```

Описание и готовый текст для установки агентом — [developr.ru/poleznoe/aptechka](https://developr.ru/poleznoe/aptechka/).

Агент ведёт домашнюю аптечку в Google-таблице: распознаёт лекарство по фото упаковки, отвечает «есть ли у нас …» и «что есть от …», следит за сроками, а по фото назначения врача говорит, что уже есть дома, что купить и у чего эффективность не доказана. Просроченное и закончившееся не прячется: агент называет его с оговоркой, почему оно не считается. Навык — идея для доработки под себя, а не готовый продукт.

Что внутри:

- `SKILL.md` — инструкция для агента: поля, сценарии, правила вопросов человеку.
- `scripts/pharmacy.cjs` — единственный путь агента к таблице. Агент не собирает API-запросы сам: скрипт держит схему, нормализует даты, ищет по действующему веществу, не даёт завести дубль и печатает `OK id=…` / `ERR …`, так что агент не может «отчитаться» об операции, которая не прошла.

## Установка

1. Node.js 18+ в окружении агента (скрипту нужен встроенный `fetch`, внешних зависимостей нет).
2. `openclaw skills install git:bouvens/openclaw-pharmacy` — навык встанет в `skills/` рабочей папки агента.
3. OAuth-клиент Google (тип Desktop) со scope `https://www.googleapis.com/auth/spreadsheets` и refresh-токен к аккаунту, у которого есть права редактора на таблицу. В каталог из `GDOCS_CREDS_DIR` (по умолчанию `/etc/gdocs`) положить `client_secret.json` (как скачан из Google Cloud Console) и `token.json` с полем `refresh_token`.
4. Создать таблицу, назвать лист `Аптечка` (или задать имя в `PHARMACY_TAB`), открыть доступ этому аккаунту.
5. Задать окружение агента: `PHARMACY_SHEET_ID=<ID из ссылки на таблицу>`.
6. `scripts/pharmacy.cjs init` — заголовки, ширина столбцов, фильтр, вычисляемый столбец «Статус» и цвет строк (просрочено, истекает, нет в наличии). Повторный запуск безопасен. После обновления навыка запусти `init` ещё раз: в таблице первых версий он удаляет столбец «Удалено» вместе со строками, помеченными в нём.

Проверка: `scripts/pharmacy.cjs add --name "Тест" --expiry 12/30`, затем `scripts/pharmacy.cjs find --name "Тест"` и `scripts/pharmacy.cjs delete --id <id>`.

## Еженедельная проверка сроков

Навык сам ничего не присылает: отчёт о просроченном и истекающем даёт задание по расписанию. Пример — по субботам в 9:00, ответ уходит в Telegram-чат:

```
openclaw cron add --name pharmacy-expiry-check \
  --cron "0 9 * * 6" --tz Europe/Moscow \
  --message "Проверь сроки в домашней аптечке по навыку pharmacy, сценарий «Проверка сроков». Если проблемных нет, так и напиши." \
  --tools exec,read --timeout-seconds 900 \
  --announce --channel telegram --to <chat id> --best-effort-deliver
```

Чтобы о сбоях задания узнавать раньше следующей недели: `openclaw cron edit <id> --failure-alert --failure-alert-after 2 --failure-alert-channel telegram --failure-alert-to <chat id>`.

## Чего навык не делает

Не назначает лечение, не меняет дозировки и не отменяет назначенное. Замену дозировки или формы он только предлагает обсудить с врачом или фармацевтом, а пометку «эффективность не доказана» ставит лишь со ссылкой на источник.

## Лицензия

MIT

## In English

An [OpenClaw](https://docs.openclaw.ai) skill that keeps a home medicine cabinet in a Google Sheet. The agent reads medicine packages from photos, answers "do we have X" and "what do we have for Y", tracks expiry dates, and turns a photo of a doctor's prescription into three lists: already at home, to buy, and efficacy not proven (only with a cited source). Expired or used-up matches are still shown, with a note why they don't count. The skill and its replies are in Russian; setup steps are above.

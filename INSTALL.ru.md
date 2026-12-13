# Установка и миграция Wardwave Backend

Интерфейс уже входит в образ панели. Выберите один сценарий. Команды для новой установки нельзя запускать поверх Remnawave.

[Установка панели](https://github.com/shashachkaaa/Wardwave/blob/main/docs/install/wardwave.md) · [Миграция панели с Remnawave](https://github.com/shashachkaaa/Wardwave/blob/main/docs/migrate/remnawave.md)

## Новая установка

Если у вас уже есть пользователи Remnawave, откройте [инструкцию по миграции](https://github.com/shashachkaaa/Wardwave/blob/main/docs/migrate/remnawave.md). Для второй независимой панели используйте отдельный сервер. Стандартные конфигурации обеих панелей используют одинаковые имена контейнеров, сети и тома PostgreSQL.

### Подготовьте сервер

Понадобятся Linux, Bash, Docker Engine с Compose v2, curl, OpenSSL, sed и права на запуск Docker и запись в `/opt`. Направьте DNS-запись `panel.example.com` на сервер. Замените этот домен своим во всех примерах. Для Caddy откройте TCP 80 и 443. Ограничьте доступ к панели своим IP до создания администратора, сохранив доступ для проверки сертификата.

```bash
docker info
docker compose version
docker pull ghcr.io/shashachkaaa/wardwave-backend:latest
```

Если загрузка образа не удалась, проверьте доступ к пакету GHCR и наличие опубликованного тега до установки.

### Запустите установщик

Скачайте [скрипт WardwaveBackend](https://github.com/shashachkaaa/WardwaveBackend/blob/main/install.sh) в пустой каталог и проверьте его содержимое перед запуском.

```bash
curl -fsSL https://raw.githubusercontent.com/shashachkaaa/WardwaveBackend/main/install.sh -o install.sh
cat install.sh
```

```bash
bash install.sh panel.example.com
```

Скрипт создаёт `/opt/wardwave/docker-compose.yml` и `.env`, генерирует секреты и запускает панель со встроенным интерфейсом, PostgreSQL и Valkey. Сохраните защищённую копию `.env`. Если загрузка прервалась после создания файлов, проверьте их и продолжите из каталога установки командами `docker compose pull` и `docker compose up -d`.

По умолчанию ссылки подписок используют `panel.example.com/api/sub`. Если уже настроили отдельную [страницу подписок](https://github.com/shashachkaaa/Wardwave-subscription-page), при первом запуске используйте вместо предыдущей команды `bash install.sh panel.example.com sub.example.com`. Второй аргумент задаёт публичный адрес без протокола и завершающего слеша. Саму страницу и её HTTPS нужно настроить отдельно.

### Подключите HTTPS и создайте администратора

```bash
cd /opt/wardwave
docker compose ps
docker compose logs --tail=100 remnawave
curl -fsS http://127.0.0.1:3001/health
```

Дождитесь статуса `healthy`. Для Caddy, установленного на самом сервере, добавьте блок в `/etc/caddy/Caddyfile` и перезагрузите конфигурацию.

```caddy
panel.example.com {
    reverse_proxy 127.0.0.1:3000
}
```

```bash
caddy validate --config /etc/caddy/Caddyfile && systemctl reload caddy
```

Для [Caddy в Docker](https://github.com/shashachkaaa/Wardwave/blob/main/docs/install/reverse-proxies/caddy.md) используйте сеть `remnawave-network` и адрес `remnawave:3000`. Оставьте метрики, PostgreSQL и порт панели доступными только локально.

Откройте `https://panel.example.com`, зарегистрируйте первого администратора и проверьте повторный вход. Подключите [ноду](https://github.com/shashachkaaa/Wardwave/blob/main/docs/install/remnawave-node.md), настройте профиль и хост, создайте тестового пользователя и проверьте его ссылку подписки в клиенте.

## Миграция с Remnawave

Этот способ сохраняет исходную базу Remnawave и запускает Wardwave на её полной копии в том же PostgreSQL. [Установщик новой панели](https://github.com/shashachkaaa/Wardwave/blob/main/docs/install/wardwave.md) здесь не нужен.

### Проверьте совместимость

Сначала перенесите панель и проверьте работу старых компонентов. Затем обновляйте страницу подписок и по одной ноде. Инструкции для каждого компонента доступны по ссылкам ниже.

[Backend](https://github.com/shashachkaaa/WardwaveBackend/blob/main/INSTALL.ru.md) · [Интерфейс](https://github.com/shashachkaaa/Wardwave-frontend/blob/main/INSTALL.ru.md) · [WardNode](https://github.com/shashachkaaa/WardNode/blob/main/INSTALL.ru.md) · [Страница подписок](https://github.com/shashachkaaa/Wardwave-subscription-page/blob/main/INSTALL.ru.md)

Пример рассчитан на стандартную установку Compose в `/opt/remnawave` с одним `docker-compose.yml`, файлом `.env`, сервисами `remnawave`, `remnawave-db`, `remnawave-redis` и локальной базой из `POSTGRES_DB`. Команды выполняйте в одной сессии Bash с правами на Docker. При внешней БД, нескольких экземплярах или отдельных воркерах согласуйте резервирование и переключение всех подключений с администратором БД.

```bash
cd /opt/remnawave
docker compose ps
docker compose config --images
docker compose exec -T remnawave-db sh -ec '
  psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "
    SELECT migration_name, finished_at, rolled_back_at
    FROM _prisma_migrations ORDER BY started_at DESC LIMIT 10;"
  df -h "$PGDATA"'
df -h "$HOME"
docker pull ghcr.io/shashachkaaa/wardwave-backend:latest
```

- Убедитесь, что `DATABASE_URL` панели указывает именно на эту БД. Имя `wardwave_copy` должно быть свободно. Нужны права создания БД и место для дампа, второй базы с индексами и журналов PostgreSQL.
- Сверьте историю с [миграциями WardwaveBackend](https://github.com/shashachkaaa/WardwaveBackend/tree/main/prisma/migrations) для выбранной сборки и проверьте параметры по [образцу окружения](https://github.com/shashachkaaa/WardwaveBackend/blob/main/.env.sample). При расхождениях, незавершённых миграциях или отсутствии `APP_SECRET` сначала проверьте переход на изолированном стенде без доступа к рабочим нодам и вебхукам. Совместимость всех версий не гарантируется.
- Запишите полученный при загрузке digest образа. Сохраните конфигурации прокси, страницы подписок, сертификаты и внешние файлы из подключённых каталогов. Дамп PostgreSQL не включает их и временные очереди Valkey.
- **Не выполняйте `docker compose down -v`** и не меняйте образ PostgreSQL, пути томов или имя проекта. Не запускайте обе панели одновременно.

### Остановите запись и восстановите копию

На время работ закройте внешний доступ к панели и API, приостановите ботов и другие источники записи, дождитесь обработки очередей. Оставьте доступ для проверок администратора. Выполняйте блоки по порядку. При любой ошибке остановитесь. До изменения файлов для возврата достаточно запустить `docker compose start remnawave`.

```bash
umask 077
backup=$(mktemp -d "$HOME/remnawave-backup.XXXXXXXX")
echo "$backup"
```

Запишите путь для отката. Проверьте, что каталог создан. Следующий блок сохранит локальный тег работающего образа, чтобы откат не зависел от изменений тега `latest`.

```bash
(
  set -eu
  cp .env docker-compose.yml "${backup:?}/"
  docker inspect -f '{{.Config.Image}}' "$(docker compose ps -q remnawave)" > "$backup/image"
  old=$(docker inspect -f '{{.Image}}' "$(docker compose ps -q remnawave)")
  docker tag "$old" "local/remnawave:$(basename "$backup")"
  docker compose stop remnawave
  docker compose exec -T remnawave-db sh -ec '
    pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Fc' > "$backup/db.dump"
  docker compose exec -T remnawave-db sh -ec '
    createdb -U "$POSTGRES_USER" -T template0 wardwave_copy
    pg_restore --exit-on-error -U "$POSTGRES_USER" -d wardwave_copy' < "$backup/db.dump"
)
```

Если база уже существует, выберите другое свободное имя во всех шагах. Не удаляйте существующую базу. Сохраните зашифрованную копию каталога резервирования вне сервера. Не публикуйте дамп и секреты.

```bash
compare_counts() {
  docker compose exec -T remnawave-db sh -ec '
    for db in "$POSTGRES_DB" wardwave_copy; do
      echo "$db"
      psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$db" -c "
        SELECT (SELECT count(*) FROM users) AS users,
               (SELECT count(*) FROM nodes) AS nodes,
               (SELECT count(*) FROM hosts) AS hosts;"
    done'
}
compare_counts
```

Продолжайте только при совпадении результатов.

### Переключите панель

1. В `.env` измените только имя базы в `DATABASE_URL`. Например, замените окончание `:5432/postgres?schema=public` на `:5432/wardwave_copy?schema=public`. Сохраните параметры подключения, `POSTGRES_DB`, `APP_SECRET`, остальные ключи, домены и путь подписок.
2. В `docker-compose.yml` измените только `services.remnawave.image` на `ghcr.io/shashachkaaa/wardwave-backend@sha256:…`, подставив полный digest. Интерфейс уже входит в образ. Сохраните сеть, сокет Valkey и настройки прокси.
3. Проверьте фактический адрес базы до запуска. [При старте](https://github.com/shashachkaaa/WardwaveBackend/blob/main/docker-entrypoint.sh) панель автоматически выполняет `prisma migrate deploy` и `prisma db seed`.

```bash
docker compose config --quiet &&
docker compose run --rm --no-deps --entrypoint node remnawave -e '
  const url = new URL(process.env.DATABASE_URL)
  console.log(url.hostname, url.pathname)
  if (url.hostname !== "remnawave-db" || url.pathname !== "/wardwave_copy") process.exit(1)
' &&
docker compose up -d --no-deps --force-recreate remnawave
```

```bash
docker compose logs --tail=150 remnawave
docker compose ps
curl -fsS http://127.0.0.1:3001/health
compare_counts
```

Дождитесь `healthy`. Проверьте вход прежнего администратора, профили, группы, лимиты, сроки действия, трафик, связь с нодами, старую ссылку подписки и API-токен. Если предлагается создать первого администратора, остановите панель и проверьте подключение к БД. После успешной проверки настройте регулярные бэкапы **wardwave_copy**, затем откройте доступ и возобновите интеграции.

### Откат

После возобновления записи исходная БД уже не содержит новых изменений. В этом случае сначала остановите запись, сохраните дамп новой базы и согласуйте перенос изменений. Следующие команды возвращают состояние на момент переключения.

Если сессия закрылась, вернитесь в каталог проекта и задайте `backup` равным записанному пути. Восстановите файлы и назначьте сохранённый образ исходному имени из Compose.

```bash
(
  set -eu
  docker compose stop remnawave
  cp "${backup:?}/.env" "$backup/docker-compose.yml" .
  original=$(cat "$backup/image")
  case "$original" in
    *@sha256:*) docker image inspect "$original" >/dev/null ;;
    *) docker tag "local/remnawave:$(basename "$backup")" "$original" ;;
  esac
  docker compose up -d --no-deps --pull never --force-recreate remnawave
  docker compose ps
)
```

Проверьте логи, вход и подписки перед открытием доступа. Копия базы остаётся для диагностики.

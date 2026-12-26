# План: Волна 2 ShipQueue - портал идей, багов и живой очереди (`/p/[slug]`) + справочник подключения меню

> **TL;DR:**
> - **О чём:** реализовать в открытом ядре `ShipQueue` (MIT) продуктовый портал `/p/[slug]` для приёма багов и идей, голосования и отображения живой очереди разработки (`Now / Next / Done / Paused`), триаж-кабинет владельца в `/admin` и канонический справочник подключения пункта меню «Идеи и баги» (`docs/portal-menu.md`) для веб-приложений и Telegram-ботов.
> - **Что делаем (4 фазы):** Ф1 добавляет строго аддитивную expand-миграцию `0007_portal_ideas_bugs_and_roadmap.sql` (0 операторов `UPDATE`/`DROP`, совместимо с `ddl-allowlist`), переводит блокировку `projects` в `appendRunEventTx` на `FOR NO KEY UPDATE` (чтобы не блокировать FK-вставки обращений), создаёт контракты портала, `PiiGuard` и структурный allowlist-очиститель PNG/JPEG/WebP от EXIF/GPS/XMP/полиглотов без `sharp`; Ф2 реализует `/api/portal/[slug]/**`, `303`-обмен одноразовых билетов `sq_ticket` со стабильным `portal_identity_secret`, персистентные лимиты, атомарный бюджет вложений `1 ГБ` (`pg_advisory_xact_lock`), триаж в `/admin`, ручной режим очереди `queue_mode = 'manual'`, изолированный модуль команд подписчиков `subscriber-commands.ts` и фоновую доставку/очистку в боевом цикле `ShipQueueDaemon.start()`; Ф3 собирает редакционный UI `/p/[slug]` и вкладку триажа `<AdminPortalTab />` в `/admin`; Ф4 оформляет канонический справочник меню `docs/portal-menu.md` и обновляет `README.md`, `docs/schema-roadmap.md` и `docs/security.md`.
> - **Результат:** любой подключённый проект (как с авто-раннером `queue_mode = 'runner'`, так и в ручном режиме `queue_mode = 'manual'`) получает защищённый или публичный портал `/p/[slug]` со сквозной связкой «пункт меню -> идея/баг -> триаж -> живая очередь -> уведомление „Сделано“ после подтверждённого выката».

**Статус:** `READY` (4 фазы, 0 новых внешних npm-зависимостей, 100% нейтральный MIT-код).

---

## Инварианты архитектуры и безопасности

1. **Строго аддитивный DDL в `0007_portal_ideas_bugs_and_roadmap.sql`:**
   - В файле миграции использовать **только** разрешённые `ddl-allowlist.ts` операторы (`CREATE TABLE IF NOT EXISTS`, `ALTER TABLE ... ADD COLUMN IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS` без `CONCURRENTLY`, так как `migrate.ts` выполняется в транзакции). **Никаких `UPDATE`, `DELETE`, `DROP` или `ALTER COLUMN` внутри `.sql`-файла!** Для исторических `SHIPPED`-пакетов с `shipped_at IS NULL` (когда нет активного `pending_self_update` на этот пакет) дата выката на витрине берётся как `coalesce(pkg.shipped_at, pkg.updated_at)`.
2. **Нулевая конкуренция с раннером на строке `projects`:**
   - Счётчик номеров обращений `#1, #2...` живёт в отдельной таблице `portal_item_counters(project_id PK, last_no)`.
   - В `appendRunEventTx` (`packages/db/src/operations.ts`) и не-ключевых блокировках строки `projects` использовать `SELECT ... FROM projects WHERE id = $1 FOR NO KEY UPDATE`, чтобы параллельные `INSERT` в дочерние таблицы с `REFERENCES projects(id)` (`FOR KEY SHARE`) никогда не ждали транзакции раннера.
   - Канонический порядок блокировок: (а) создание обращения блокирует только `portal_item_counters FOR UPDATE`; (б) голосование «Поддержать» блокирует только `portal_items FOR UPDATE`; (в) триаж с привязкой к пакетам и завершение `SHIPPED` / `CANCELLED` блокируют задействованные таблицы строго сверху вниз: `projects` -> `runs` -> `packages` -> `portal_items (ORDER BY id ASC FOR UPDATE)`.
3. **Приватность без сбора ПДн (Privacy by design) и защита ИИ-контура:**
   - 0 колонок для ФИО, телефонов и email. Стабильный `voter_hash = HMAC-SHA256(portal_identity_secret, slug + ":uid:" + actor_uid)` отделён от ротируемого проектного `bridge_secret` (хранящегося в закрытой таблице `project_portal_secrets`), поэтому ротация `bridge_secret` сохраняет авторам доступ к их багам, голосам и подпискам.
   - Баги при подаче всегда `visibility = 'owner_only'`. Скриншоты (`portal_attachments`) доступны строго сессии `/admin` либо автору конкретного обращения (`voter_hash === item.author_voter_hash`).
   - Сырой пользовательский текст никогда автоматически не отправляется в облачные ИИ-модели; создание пакета `promote_to_package` требует явного подтверждения владельцем в `/admin` и проходит проверки `PiiGuard`, `SecretRedactor` и `parseOpenPhases >= 1` (на проектах `queue_mode = 'runner'`, включая повторную проверку при переходе `DRAFT -> QUEUED`).
4. **Подтверждённый выкат `SHIPPED` и `pending_self_update`:**
   - В `transitionRun` (`apps/web/src/lib/runner-service.ts`) запретить прямой переход `toStatus === "SHIPPED"` (`409 USE_SHIP_COMPLETE_ENDPOINT`), а при `toStatus === "CANCELLED"` вызывать `unlinkPortalItemsOnPackageCancelTx`.
   - Пакет считается подтверждённо выкаченным на витрине (`'done'`), в `link_to_package` и в `mark_duplicate` строго при `status === 'SHIPPED' && (shipped_at !== null || !isPendingSelfUpdatePackage)`. В `completeRunnerShip` при `pendingSelfUpdate != null` оставлять `shipped_at = NULL` до `reportSelfUpdateOutcome`: при `outcome === 'verified'` ставить `shipped_at = now` и вызывать `completePortalItemsOnPackageShipTx`, а при `outcome === 'rolled_back'` переводить `packages.status = 'FAILED'` (`shipped_at = NULL`) и вызывать `unlinkPortalItemsOnPackageCancelTx`.

---

## Таблица контрольных сценариев «на входе - на выходе»

| № | Сценарий на входе | Ожидаемый выход |
|---|---|---|
| 1 | Пользователь переходит по `/api/portal/acme-crm/bridge?sq_ticket=<valid>&from=/deals&v=v12` -> отправляет баг (`severity = 'blocker'`) с PNG-скриншотом (содержащим EXIF GPS). Затем `bridge_secret` ротируют; затем другой пользователь открывает прямой URL скриншота; старый `sq_ticket` отправляют повторно | Первый вход гасит `jti`, ставит 2-часовую `HttpOnly; Secure; SameSite=Lax; Path=/` куку `sq_team_acme-crm` и делает `303` на `/p/acme-crm?from=/deals&v=v12` без `sq_ticket`; EXIF вырезан; баг `owner_only`, создано уведомление `owner_telegram`; после ротации `bridge_secret` автор по новому билету видит свой баг; чужой пользователь получает `403/404` на скриншот; повтор `sq_ticket` -> `401 TICKET_REPLAYED` |
| 2 | Неавторизованный запрос к `team_bridge`-проекту vs открытие `public`-проекта с 0 карточек и 0 идей | На `team_bridge` -> `401` (0 утечек названий пакетов); на `public` -> чистые пустые состояния и кнопка подачи первой идеи |
| 3 | Отправка текста с телефоном `+7 (900) 000-00-00`, `.svg` под именем `a.png` и `<script>alert(1)</script>`; затем маскирование ПДн, стектрейс `app.ts:1234:56`, Unix timestamp `1766647641` и WebP с `VP8X` + `'EXIF'` + `'XMP '` | `.svg` -> `415 UNSUPPORTED_IMAGE_FORMAT`; сырой телефон -> `400 PII_DETECTED`; после `maskPersonalData` телефон заменён на `[ТЕЛЕФОН СКРЫТ]`, стектрейс и timestamp проходят, WebP очищен со сбросом битов `0x08\|0x04` в `VP8X` и пересчётом `RIFF` size, `<script>` экранирован как plain-text |
| 4 | Идея `#1` (голос автора в `portal_votes` -> `1`) + 2 голоса коллег (`3`); отказ `#2` с причиной `< 10` симв.; цепочка слияний `#3 -> #1`, затем `#1 -> #4` параллельно с голосованием; привязка к пакету -> подтверждённый `SHIPPED`; позднее слияние `#5 -> #4` | Отказ `#2` -> `400`; при `#1 -> #4` дочерний `#3` перепривязан напрямую к `#4` (глубина `<= 1`), `votes_count = COUNT(*)` без задвоений; при `SHIPPED` ставится `shipped_at` и по 1 записи `portal_notifications` на подписчика (`dedup_key`); поздний `#5` сразу закрывается с уведомлением |
| 5 | Техпакет `auto-incident-*`, черновой `draft_public_title`, упавший `FAILED`-пакет, отмена пакета любым из 3 путей (`cancelQueuedPackage`, `decideRun("cancel")`, `transitionRun -> CANCELLED`), и отправка бага на `team_bridge` при исчерпанном `1 ГБ` бюджете картинок | `auto-incident-*`, `plan_path` и неопубликованный `draft_public_title` скрыты; `FAILED` в бакете `'paused'`; все 3 пути `CANCELLED` возвращают привязанную идею из `linked_to_queue`; на `team_bridge` при полном бюджете `1 ГБ` текст бага сохраняется (`201`, `attachments_dropped_quota: true`) |

---

## Фаза 1. Миграция БД 0007, FOR NO KEY UPDATE, контракты портала, PiiGuard и очистка изображений - `[x]`

- **Область файлов (`scope_files`):**
  - `packages/db/migrations/0007_portal_ideas_bugs_and_roadmap.sql` (новый файл)
  - `packages/db/src/schema.ts`
  - `packages/db/src/operations.ts`
  - `packages/db/src/__tests__/portal-constraints.test.ts` (новый файл)
  - `packages/contracts/src/phase-parser.ts` (новый файл)
  - `packages/contracts/src/portal-schema.ts` (новый файл)
  - `packages/contracts/src/pii-guard.ts` (новый файл)
  - `packages/contracts/src/image-sanitize.ts` (новый файл)
  - `packages/contracts/src/portal-bridge-token.ts` (новый файл)
  - `packages/contracts/src/import-packages-schema.ts`
  - `packages/contracts/src/dto.ts`
  - `packages/contracts/src/index.ts`
  - `packages/contracts/src/__tests__/portal-contracts-and-media.test.ts` (новый файл)
  - `apps/runner/src/engine/phase-parser.ts`
- **Детали реализации:**
  1. **Миграция `packages/db/migrations/0007_portal_ideas_bugs_and_roadmap.sql` и `packages/db/src/schema.ts` (строго аддитивный DDL без `UPDATE`/`DROP`/`CONCURRENTLY`, все таблицы экспортировать в `schema`):**
     - `projects`: `ADD COLUMN IF NOT EXISTS queue_mode TEXT NOT NULL DEFAULT 'runner'`, `ADD CONSTRAINT` / `CHECK (queue_mode IN ('runner', 'manual'))`, `portal_access_mode TEXT NOT NULL DEFAULT 'disabled'` (`'disabled' | 'public' | 'team_bridge'`), `portal_team_code_hash TEXT`, `portal_auto_publish_cards BOOLEAN NOT NULL DEFAULT false`, `portal_tagline TEXT`.
     - `packages`: `ADD COLUMN IF NOT EXISTS draft_public_title TEXT`, `draft_public_summary TEXT`, `published_public_title TEXT`, `published_public_summary TEXT`, `published_at TIMESTAMPTZ`, `shipped_at TIMESTAMPTZ`.
     - Новые таблицы (`CREATE TABLE IF NOT EXISTS` с `ON DELETE CASCADE` от `projects` / `portal_items` и `ON DELETE SET NULL` для `linked_package_id` / `duplicate_of_item_id`):
       - `portal_item_counters (project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, last_no INTEGER NOT NULL DEFAULT 0)`;
       - `project_portal_secrets (project_id UUID PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, bridge_secret TEXT NOT NULL, rotated_at TIMESTAMPTZ NOT NULL DEFAULT now())`;
       - `portal_consumed_tickets (jti_hash TEXT PRIMARY KEY, expires_at TIMESTAMPTZ NOT NULL)` + индекс `(expires_at)`;
       - `portal_rate_buckets (bucket_key TEXT PRIMARY KEY, hits INTEGER NOT NULL DEFAULT 0, bytes_total BIGINT NOT NULL DEFAULT 0, expires_at TIMESTAMPTZ NOT NULL)` + индекс `(expires_at)`;
       - `portal_items (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE, public_number INTEGER NOT NULL, kind TEXT NOT NULL CHECK (kind IN ('idea', 'bug')), title TEXT NOT NULL CHECK (char_length(title) <= 160), body TEXT NOT NULL CHECK (char_length(body) <= 4000), source_screen TEXT, source_version TEXT, severity TEXT CHECK (severity IS NULL OR severity IN ('blocker', 'normal', 'minor')), visibility TEXT NOT NULL CHECK (visibility IN ('public', 'owner_only')), moderation_status TEXT NOT NULL CHECK (moderation_status IN ('pending_triage', 'approved_public', 'owner_only_accepted', 'linked_to_queue', 'shipped', 'duplicate', 'declined')), decision_note TEXT, duplicate_of_item_id UUID REFERENCES portal_items(id) ON DELETE SET NULL, linked_package_id UUID REFERENCES packages(id) ON DELETE SET NULL, author_voter_hash TEXT NOT NULL, author_display_label TEXT, votes_count INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (project_id, public_number), CHECK (duplicate_of_item_id IS NULL OR duplicate_of_item_id <> id), CHECK (moderation_status <> 'declined' OR char_length(btrim(coalesce(decision_note, ''))) >= 10))` + индексы `(project_id, kind, moderation_status, votes_count DESC, id DESC)`, `(project_id, kind, moderation_status, created_at DESC, id DESC)`, `(project_id, author_voter_hash, created_at DESC, id DESC)`, `(linked_package_id) WHERE linked_package_id IS NOT NULL`, `(duplicate_of_item_id) WHERE duplicate_of_item_id IS NOT NULL`;
       - `portal_votes (item_id UUID NOT NULL REFERENCES portal_items(id) ON DELETE CASCADE, voter_hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (item_id, voter_hash))`;
       - `portal_attachments (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), item_id UUID NOT NULL REFERENCES portal_items(id) ON DELETE CASCADE, mime_type TEXT NOT NULL CHECK (mime_type IN ('image/png', 'image/jpeg', 'image/webp')), size_bytes INTEGER NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 3145728), sha256 TEXT NOT NULL, content_bytes BYTEA NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now())` + индекс `(item_id)`;
       - `portal_subscriptions (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), voter_hash TEXT NOT NULL UNIQUE, telegram_link_token_hash TEXT UNIQUE, telegram_link_token_expires_at TIMESTAMPTZ, telegram_chat_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), linked_at TIMESTAMPTZ)`;
       - `portal_notifications (id UUID PRIMARY KEY DEFAULT gen_random_uuid(), project_id UUID NOT NULL REFERENCES projects(id) ON DELETE CASCADE, item_id UUID REFERENCES portal_items(id) ON DELETE CASCADE, target_kind TEXT NOT NULL CHECK (target_kind IN ('owner_telegram', 'subscriber_telegram')), target_ref TEXT NOT NULL, event_kind TEXT NOT NULL, message_text TEXT NOT NULL, dedup_key TEXT NOT NULL UNIQUE, status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sending', 'sent', 'failed')), attempts INTEGER NOT NULL DEFAULT 0, lease_expires_at TIMESTAMPTZ, last_error TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), sent_at TIMESTAMPTZ)` + индекс `(status, lease_expires_at, created_at ASC)`.
  2. **Контракты `@shipqueue/contracts`:**
     - Вынести `parseOpenPhases` в `packages/contracts/src/phase-parser.ts` и реэкспортировать в `apps/runner/src/engine/phase-parser.ts`.
     - В `importPackageItemSchema` добавить опциональные `public_title: z.string().trim().min(1).max(160).optional()` и `public_summary: z.string().trim().max(1000).optional()`.
     - `portal-schema.ts`: исчерпывающий `derivePortalBucket(status, { isPendingSelfUpdate })` по всем 26 `PackageRunStatus` (`'done'`: `SHIPPED` если `!isPendingSelfUpdate`, иначе `'now'`; `'next'`: `QUEUED`; `'now'`: `AUDITING`, `AWAITING_OWNER_INPUT`, `EXECUTING`, `VERIFYING`, `PREMERGE`, `READY_FOR_STAGING`, `STAGING`, `AWAITING_ACCEPTANCE`, `REVISION_QUEUED`, `AWAITING_OWNER_MIGRATION`, `SHIPPING`, `WAITING_QUOTA`, `WAITING_SCOPE`; `'paused'`: `PAUSED`, `PAUSED_BUDGET`, `PAUSED_RECOVERY`, `CONFLICT_BLOCKED`, `NEEDS_RESCOPE`, `SHIP_LOCK_BUSY`, `DEPLOY_UNKNOWN`, `BLOCKED`, `FAILED`; `'hidden'`: `DRAFT`, `CANCELLED`), `computeQueuePositions` (`priority_score DESC, created_at ASC, key ASC`), `MANUAL_PACKAGE_TRANSITIONS`, `sanitizeSourceScreen` и allowlist DTO.
     - `image-sanitize.ts` (`sanitizeImageBuffer`): allowlist чанков PNG (обрезка по первому `IEND`), JPEG (все сегменты и progressive `SOS` до первого `EOI` `FF D9`, только базовый 16-байтный `APP0` JFIF без thumbnail и 12-байтный `APP14` Adobe, обрезка хвоста после `EOI`) и WebP (RFC 9649: чётный padding, allowlist чанков, удаление `'EXIF'` и `'XMP '`, сброс битов `0x08 | 0x04` в `'VP8X'`, пересчёт `uint32LE` RIFF size); отказ на SVG/HTML/GIF/битые буферы.
     - `pii-guard.ts` (`detectPersonalData`, `maskPersonalData`): телефоны, email, СНИЛС (mod 101 / формат), серия и номер паспорта; 0 ложных срабатываний на стектрейсы `app.ts:1234:56`, UUID, Unix timestamps и 40-символьные SHA.
     - `portal-bridge-token.ts`: `signPortalBridgeTicket` / `verifyPortalBridgeTicket` (HMAC-SHA256 `{ slug, actor_uid, role_label, exp, jti }`, `TTL <= 300 с`).
  3. **Блокировки и хелперы `packages/db/src/operations.ts`:**
     - В `appendRunEventTx` заменить `FOR UPDATE` на `FOR NO KEY UPDATE` на таблице `projects`; добавить транзакционные хелперы `completePortalItemsOnPackageShipTx` и `unlinkPortalItemsOnPackageCancelTx`.
- **Красные тесты (до кода):**
  - `portal-contracts-and-media.test.ts` (включая проверку `classifySqlMigrations` из `ddl-allowlist.ts` на реальном файле `0007_portal_ideas_bugs_and_roadmap.sql` -> `safe === true && has_contract_migration === false`!) и `portal-constraints.test.ts` (включая тест на 2 параллельных соединениях: незакоммиченный `FOR NO KEY UPDATE` на `projects` не блокирует `INSERT INTO portal_items`).
- **Критерий «Готово»:**
  `pnpm db:migrate` на тестовой БД `:55434` (через `DATABASE_URL=postgres://shipqueue_test:shipqueue_test_pw@127.0.0.1:55434/shipqueue_test`) + `pnpm typecheck && pnpm lint && pnpm build && pnpm test:isolated && pnpm check:floor-guard && pnpm check:oss-hygiene --full-history` == exit 0.

---

## Фаза 2. API портала, персистентные лимиты, бюджет вложений 1 ГБ, триаж и доставка уведомлений в демоне - `[x]`

- **Область файлов (`scope_files`):**
  - `apps/web/src/lib/body-limit.ts` (новый файл)
  - `apps/web/src/lib/portal-auth.ts` (новый файл)
  - `apps/web/src/lib/portal-service.ts` (новый файл)
  - `apps/web/src/lib/auth.ts`
  - `apps/web/src/lib/admin-service.ts`
  - `apps/web/src/lib/cli-service.ts`
  - `apps/web/src/lib/runner-service.ts`
  - `apps/web/src/lib/self-improve-service.ts`
  - `apps/web/src/app/api/runner/runs/[id]/artifacts/route.ts`
  - `apps/web/src/app/api/portal/[slug]/bridge/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/team-login/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/logout/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/roadmap/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/items/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/items/[id]/vote/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/subscriptions/link-token/route.ts` (новый файл)
  - `apps/web/src/app/api/portal/[slug]/attachments/[id]/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/projects/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/projects/[id]/portal/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/packages/[id]/cancel/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/packages/[id]/manual-status/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/packages/[id]/public-card/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/portal/items/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/portal/items/[id]/decide/route.ts` (новый файл)
  - `apps/web/src/app/api/admin/portal/notifications/[id]/retry/route.ts` (новый файл)
  - `apps/web/src/app/api/cli/packages/cancel/route.ts` (новый файл)
  - `apps/web/src/app/api/cli/portal/mint-ticket/route.ts` (новый файл)
  - `apps/web/src/app/api/runner/portal/subscriptions/link/route.ts` (новый файл)
  - `apps/web/src/app/api/runner/portal/subscriptions/unlink/route.ts` (новый файл)
  - `apps/web/src/app/api/runner/portal/notifications/claim/route.ts` (новый файл)
  - `apps/web/src/app/api/runner/portal/notifications/[id]/report/route.ts` (новый файл)
  - `apps/web/src/__tests__/portal-api-and-triage.test.ts` (новый файл)
  - `apps/runner/src/engine/api-client.ts`
  - `apps/runner/src/telegram/subscriber-commands.ts` (новый файл)
  - `apps/runner/src/telegram/bridge.ts`
  - `apps/runner/src/daemon.ts`
  - `apps/runner/src/cli.ts`
  - `apps/runner/src/__tests__/portal-telegram-bridge.test.ts` (новый файл)
- **Детали реализации:**
  1. **Публичные и `team_bridge` эндпоинты `/api/portal/[slug]/**`:**
     - Раздельные секреты `portal_cookie_secret` и `portal_identity_secret` в закрытом `system_state` (или env), редактируемые в `getWebSecretRedactor()`.
     - `GET /api/portal/[slug]/bridge`: проверка `sq_ticket`, гашение `jti_hash` в `portal_consumed_tickets` (`401 TICKET_REPLAYED`), 2-часовая кука `sq_team_<slug>` (`HttpOnly; Secure; SameSite=Lax; Path=/; Max-Age=7200`), `303 See Other` на чистый `/p/<slug>?from=...&v=...`.
     - `POST /api/portal/[slug]/items`: проверка `Origin` + `X-Requested-With: ShipQueuePortal`; потоковый `readBodyWithByteLimit` (`<= 10 МБ` -> `413`) до `formData()` и семафор на 2 загрузки; персистентные лимиты в `portal_rate_buckets` (`<= 5`/ч и `<= 15`/сут на `ip_hash`/`voter_hash`, `<= 60`/ч на `public`-проект -> `429 RATE_LIMITED`; байты `15 МБ/ч`, `30 МБ/сут`); очистка `sanitizeImageBuffer` в памяти; резервирование бюджета (`200 МБ` на проект / `500 МБ` `public` `pending_triage` / `1 ГБ` глобально) под `pg_advisory_xact_lock` (на `team_bridge` при исчерпании квоты сохранять текст бага без вложений `201`, `attachments_dropped_quota: true`); вставка `portal_items`, обязательная вставка голоса автора в `portal_votes` и вставка `owner_telegram` (сразу для багов и `team_bridge`, 15-минутный дайджест для идей на `public`).
     - Голосование под `portal_items FOR UPDATE` -> `COUNT(*)`; одноразовая подписка Telegram (TTL 30 мин, обнуление токена после привязки); закрытый `GET /api/portal/[slug]/attachments/[id]` (строго `/admin` или автор).
  2. **Ядро раннера, CLI и триаж `/api/admin/**`:**
     - В `importPackages`: поддержка `public_title`/`public_summary` (при `portal_auto_publish_cards = true` сразу заполнять `published_public_*`).
     - В `claimNextRun`: фильтр `projects.queue_mode = 'runner'`, `FOR NO KEY UPDATE` где не меняются PK/slug, и сортировка `ORDER BY priority_score DESC, created_at ASC, key ASC`.
     - В `transitionRun`: отказ `409 USE_SHIP_COMPLETE_ENDPOINT` на `toStatus === "SHIPPED"`; вызов `unlinkPortalItemsOnPackageCancelTx` при `toStatus === "CANCELLED"`.
     - Финализация `SHIPPED` и `pending_self_update`: в `completeRunnerShip` при `pendingSelfUpdate == null` сразу ставить `shipped_at = now` и вызывать `completePortalItemsOnPackageShipTx`; при `pendingSelfUpdate != null` отложить до `reportSelfUpdateOutcome` (`verified` -> `shipped_at = now` + закрытие обращений; `rolled_back` -> `packages.status = 'FAILED'`, `shipped_at = NULL`, `unlinkPortalItemsOnPackageCancelTx`). Аналогично в `decideRun("mark_shipped")` и `ship_manual`.
     - Отмена пакетов без `run` (`cancelQueuedPackage` + CLI `shipqueue package cancel`), ручные переходы `MANUAL_PACKAGE_TRANSITIONS` (с повторной проверкой `parseOpenPhases >= 1` при `DRAFT -> QUEUED` на `queue_mode = 'runner'`), CLI `shipqueue portal mint-ticket`, регистрация проекта `POST /api/admin/projects`, настройки портала и ротация `bridge_secret` (одноразовый показ), все действия триажа (`approve_public`, `accept_private_bug`, `decline` с удалением `portal_attachments`, `mark_item_shipped`, `mark_duplicate` с перепривязкой дочерних дублей до глубины `<= 1`, `link_to_package`, `promote_to_package`).
  3. **Демон раннера и Telegram-подписчики:**
     - В `POST /api/runner/portal/notifications/claim`: reaper просроченных `sending` (`attempts >= 3 -> 'failed'`), очистка протухших `portal_consumed_tickets` и `portal_rate_buckets`, очистка старых вложений (`shipped`/`duplicate` > 90 дн., `owner_only_accepted` > 180 дн.) и захват уведомлений на 60 с.
     - Подключить `dispatchPortalNotifications()` в боевой цикл `ShipQueueDaemon.start()` (`dispatchAvailableSlots` в `daemon.ts`).
     - В `bridge.ts` (`handleUpdate`) **первым шагом строго ДО `authorizeTelegramUpdate()`** маршрутизировать личные текстовые команды `/start sub_<token>`, `/unsubscribe`, `/stop`, `/feedback` в изолированный `subscriber-commands.ts` (без доступа к методам управления раннером) + `BotCommandScopeChat`.
- **Красные тесты (до кода):**
  - `portal-api-and-triage.test.ts` и `portal-telegram-bridge.test.ts` (покрытие всех 5 сценариев таблицы, гонки `pg_advisory_xact_lock`, `A -> B -> C`, `pending_self_update` `rolled_back`, всех 3 путей `CANCELLED` и боевого `daemon.start()` при паузе очереди).
- **Критерий «Готово»:**
  `pnpm typecheck && pnpm lint && pnpm build && pnpm test:isolated && pnpm check:floor-guard && pnpm check:oss-hygiene --full-history` == exit 0.

---

## Фаза 3. Клиентский интерфейс портала `/p/[slug]` и вкладка триажа в `/admin` - `[ ]`

- **Область файлов (`scope_files`):**
  - `apps/web/src/app/p/[slug]/page.tsx` (новый файл)
  - `apps/web/src/app/p/[slug]/portal-client.tsx` (новый файл)
  - `apps/web/src/app/p/[slug]/portal-submit-modal.tsx` (новый файл)
  - `apps/web/src/app/p/[slug]/portal-team-gate.tsx` (новый файл)
  - `apps/web/src/app/admin/admin-portal-tab.tsx` (новый файл)
  - `apps/web/src/app/admin/admin-dashboard-client.tsx`
  - `apps/web/src/app/admin/admin-run-detail.tsx`
  - `apps/web/src/__tests__/portal-ui.test.ts` (новый файл)
- **Детали реализации:**
  1. **Интерфейс `/p/[slug]` (чистая редакционная эстетика в палитре `globals.css`, системные шрифты, без внешних запросов и без ссылок на чужие порталы, тач-цели `>= 44px`):**
     - При наличии `?sq_ticket=...` на `page.tsx` -> серверный `redirect('/api/portal/' + encodeURIComponent(slug) + '/bridge?...')`.
     - Шапка проекта (`name`, `portal_tagline`, кнопка «Выход» для `team_bridge` и кнопка **«Сообщить о баге / Предложить идею»**).
     - Вкладка **«Живая очередь»** (для `queue_mode = 'manual'` скрывается, если опубликованных карточек `0`): колонки *«Сейчас в работе»*, *«В очереди»* (с номером места `1..N` и нейтральным бейджем *«ждёт связанную задачу»*), *«Сделано»* (с датой `shipped_at`) + сворачиваемый блок *«Приостановлено»*.
     - Вкладки **«Идеи»** (сортировка «По поддержке / Новые», кнопка «Поддержать», ответ владельца, плашка очереди) и **«Мои обращения»** (статус своих багов/идей, просмотр своих скриншотов, кнопка 30-минутной привязки Telegram).
     - Форма подачи: автоподстановка `?type=bug|idea&from=...&v=...`, радиокнопки `severity` (`Блокер / Обычный / Мелочь`) для багов, до 3 скриншотов (`<= 3 МБ`, с клиентским ужатием крупных фото) через `Ctrl+V` / выбор файла, черновик в `sessionStorage`, предупреждение о персональных данных и кнопка **«Замаскировать данные и отправить»** в 1 клик при срабатывании `PiiGuard`.
  2. **Вкладка триажа в `/admin`:**
     - В `admin-dashboard-client.tsx` вкладка `"portal"` в Top Bar с бейджем `Идеи и баги: {pending_triage_count}`.
     - В `admin-run-detail.tsx` кнопки `MANUAL_PACKAGE_TRANSITIONS` для пакетов без активного `run` (включая редактор `inline_plan_md` перед постановкой `DRAFT -> QUEUED`).
     - В `admin-portal-tab.tsx`: `+ Проект`, настройки `queue_mode`, `portal_access_mode` и `portal_auto_publish_cards`, выпуск/ротация `bridge_secret` с одноразовым показом для копирования, фильтр по `severity`, все действия триажа, редактор публичных карточек очереди и блок здоровья уведомлений/дискового бюджета `1 ГБ`.
- **Красные тесты (до кода):**
  - `portal-ui.test.ts`: plain-text экранирование HTML/скриптов без XSS, редирект `?sq_ticket=`, автоподстановка `from`/`v`, выбор `severity`, маскирование ПДн в форме, скрытие пустой очереди на `manual`-проекте, рендер колонок и показ `bridge_secret`.
- **Критерий «Готово»:**
  `pnpm typecheck && pnpm lint && pnpm build && pnpm test:isolated && pnpm check:floor-guard && pnpm check:oss-hygiene --full-history` == exit 0.

---

## Фаза 4. Справочник интеграции меню `docs/portal-menu.md` и обновление публичной документации - `[ ]`

- **Область файлов (`scope_files`):**
  - `docs/portal-menu.md` (новый файл)
  - `docs/schema-roadmap.md`
  - `docs/security.md`
  - `README.md`
- **Детали реализации:**
  1. Создать канонический справочник `docs/portal-menu.md` с нейтральными примерами (`https://shipqueue.example.com/p/acme-crm`) и 4 компактными шаблонами подключения пункта меню «Идеи и баги» с передачей `from`, `v` и подписанного `sq_ticket` (`HMAC-SHA256`, `TTL <= 300 с`, одноразовый `jti`):
     - Next.js App Router (нативный `<a target="_blank" rel="noopener noreferrer">` без RSC-prefetch + серверный роут `/api/portal-bridge`);
     - статический SPA на TypeScript/HTML (чистая ссылка без секретов в клиентском бандле);
     - Python / Flask (`from_page=request.path` + серверный `/portal-bridge`);
     - Telegram-бот (команда `/feedback` с автовыпуском 5-минутного `sq_ticket` для закрытых проектов).
  2. Обновить `docs/schema-roadmap.md` (отметить реализацию Wave 2 в `0007`), `docs/security.md` (раздел про изоляцию `project_portal_secrets`, `portal_identity_secret`, allowlist-очистку PNG/JPEG/WebP, квоты `1 ГБ` и `subscriber-commands.ts`) и `README.md` (обзор портала `/p/[slug]` и CLI-команд `package cancel` / `portal mint-ticket`).
- **Критерий «Готово»:**
  `pnpm typecheck && pnpm lint && pnpm build && pnpm test:isolated && pnpm check:floor-guard && pnpm check:oss-hygiene --full-history` == exit 0.
